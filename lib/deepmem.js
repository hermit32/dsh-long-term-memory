/**
 * 深度记忆机制（v2.1）：增量深度提取 + 周期性深度整合。
 *
 * 与 Curator 的关系：
 * - Curator 负责“短期原子事实 + 长期摘要”的常规两阶段整理（保留原有机制）；
 * - DeepMemory 是**独立**的一层：每轮结束后做增量深度分析，周期性做跨会话整合，
 *   补全事件背景、前因后果、情感变化与相关细节，维护分类体系、关联关系、
 *   有效期与共同回忆录；不替换、不停用原有摘要机制。
 *
 * 纯函数部分（提示词构造、JSON 解析、ops 校验、规则提取）与 IO 部分（DeepMemoryService）
 * 都在本模块，前者可直接单测。
 * @module dsh-memory-feiyu/deepmem
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { byteLength, estimateTokens, fitTextToBudget, oneLine, truncateUtf8, bigramSketch, sketchOverlap } from './text.js';
import { classifyText, categoryPath, coverageOf, normalizeCategory, renderTaxonomyTree, taxonomyChoices } from './taxonomy.js';
import {
  isEffective,
  normalizeAffect,
  normalizeConfidence,
  normalizeEvidenceType,
  normalizeValidity,
  scoreSignificance,
  shouldExpire,
  validityOf,
} from './lifecycle.js';
import { isRootWorkspaceSession } from './curator.js';
import { scoreMemoirCandidate } from './memoir.js';
import { bigramOverlap } from './core.js';
import { assertNoSecrets } from './store.js';

export const DEEP_VERSION = 2;

/** v2.1.2：补偿队列与游标兼容常量。 */
export const DEEP_SCHEMA = 2;
export const MAX_TASKS = 200;
/** v2.2：已完成任务保留上限（可安全清理，不影响任何未完成工作）。 */
export const MAX_FINISHED_TASKS = 300;
export const MAX_COMPENSATION_ATTEMPTS = 5;
export const COMPENSATION_BACKOFF_BASE_MS = 10 * 60_000;
export const COMPENSATION_BACKOFF_MAX_MS = 6 * 3_600_000;
export const MAX_COMPENSATION_PER_RUN = 2;
// 2.4.2 周期整合：queue + 已认领批次的 ID 总数上限；超出只淘汰最早的未认领 ID，并写 journal 与 overflow 记录。
export const MAX_CONSOLIDATION_QUEUE = 5000;
// 系统性写故障：磁盘/权限/状态文件/来源文件整体异常时，不应在失败后立刻放行后续自动批次。
const SYSTEMIC_WRITE_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'EMFILE', 'ENFILE',
  'EBUSY', 'ENOENT', 'ENOTDIR', 'ESTALE', 'EXDEV', 'STATE_WRITE_FAILED', 'MEMORY_CORRUPT',
]);

function lastUserSeqOf(turn) {
  const seqs = (turn?.messages ?? []).filter((message) => message.role === 'user').map((message) => Number(message.seq) || 0);
  return seqs.length > 0 ? Math.max(...seqs) : 0;
}

function lastEventSeqOf(turn) {
  const seqs = (turn?.messages ?? []).map((message) => Number(message.seq) || 0);
  return Math.max(Number(turn?.endSeq) || 0, ...seqs, 0);
}

/**
 * 旧游标（回合号 +1 偏移、只有 lastSeq）→ 内容水位。
 *
 * 判定依据只用"用户消息 seq"：一个回合只要它的用户消息都在 lastSeq 之内，
 * 就认为该回合的内容已被旧回溯消费过（旧切片取的是当时的完整文本）。
 * 尾部 turn/end、工具事件、系统事件即使 seq 更大，也不构成"新对话"。
 *
 * @returns {{schema:number,lastTurn:number,lastUserSeq:number,lastScannedSeq:number,derived:boolean,covered:number,pending:number,evidence:object}}
 */
export function resolveSessionCursor(cursor, turns) {
  const list = Array.isArray(turns) ? turns : [];
  const raw = cursor && typeof cursor === 'object' ? cursor : {};
  if (Number(raw.schema) >= DEEP_SCHEMA) {
    const lastUserSeq = Number(raw.lastUserSeq) || 0;
    return {
      schema: DEEP_SCHEMA,
      lastTurn: Number(raw.lastTurn) || 0,
      lastUserSeq,
      lastScannedSeq: Number(raw.lastScannedSeq ?? raw.lastSeq) || 0,
      derived: false,
      covered: list.filter((turn) => lastUserSeqOf(turn) > 0 && lastUserSeqOf(turn) <= lastUserSeq).length,
      pending: list.filter((turn) => lastUserSeqOf(turn) > lastUserSeq).length,
      evidence: { source: 'schema2' },
    };
  }
  const lastSeq = Number(raw.lastSeq) || 0;
  const oldLastTurn = Number(raw.lastTurn) || 0;
  const coveredTurns = list.filter((turn) => {
    const userSeq = lastUserSeqOf(turn);
    return userSeq > 0 && userSeq <= lastSeq;
  });
  const lastCovered = coveredTurns.at(-1) ?? null;
  const lastUserSeq = lastCovered ? lastUserSeqOf(lastCovered) : 0;
  const pendingTurns = list.filter((turn) => lastUserSeqOf(turn) > lastUserSeq);
  const physicalLastTurn = list.at(-1)?.turn ?? 0;
  const offset = oldLastTurn > 0 && physicalLastTurn > 0 ? oldLastTurn - physicalLastTurn : 0;
  let classification = 'exact';
  if (coveredTurns.length === 0) classification = 'no-covered-turn';
  else if (pendingTurns.length === 0) classification = 'fully-covered';
  else classification = 'has-new-turns';
  if (offset > 1 && pendingTurns.length === 0) classification = 'offset-drift-covered';
  return {
    schema: 1,
    lastTurn: lastCovered?.turn ?? 0,
    lastUserSeq,
    lastScannedSeq: lastSeq,
    derived: true,
    covered: coveredTurns.length,
    pending: pendingTurns.length,
    evidence: {
      source: 'legacy-lastSeq',
      oldLastTurn,
      oldLastSeq: lastSeq,
      physicalLastTurn,
      offset,
      coveredLastTurn: lastCovered?.turn ?? 0,
      coveredLastEndSeq: lastCovered ? lastEventSeqOf(lastCovered) : 0,
      pendingTurns: pendingTurns.map((turn) => turn.turn),
      classification,
    },
  };
}

export const DEFAULT_DEEP_CONFIG = Object.freeze({
  deepEnabled: true,
  deepIncrementalEnabled: true,
  deepMinPendingTurns: 3,
  deepTurnsPerCall: 6,
  deepMaxBytes: 48000,
  deepMaxTokens: 12000,
  deepMaxOutputTokens: 4000,
  deepMaxOutputTokensCap: 12000,
  deepReasoningEffort: 'low',
  deepRunsPerHour: 2,
  deepCooldownMs: 60000,
  deepMaxOpsPerCall: 16,
  deepConsolidationEnabled: true,
  deepConsolidationIntervalHours: 72,
  deepConsolidationMinEntries: 12,
  deepConsolidationRunsPerDay: 2,
  // 2.4.2：按真实新增条数分批；旧 deepConsolidationIntervalHours / deepConsolidationMinEntries 仅为兼容保留，不再生效。
  deepConsolidationBatchSize: 15,
  deepConsolidationCandidateMax: 20,
  deepConsolidationInputMaxBytes: 24000,
  deepConsolidationRounds: 2,
  deepConsolidationHoursPerRun: 6,
  deepTransientTtlHours: 720,
  deepMemoirEnabled: true,
  deepMemoirMinSignals: 2,
  deepMaxSessionsPerRun: 6,
  deepTimeoutMs: 180000,
});

const MEMORY_OP_VALUES = new Set(['add', 'update']);

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function bigramSet(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  const set = new Set();
  for (let index = 0; index + 1 < value.length; index += 1) set.add(value.slice(index, index + 2));
  return set;
}

/** 被遗忘内容被新文本覆盖的比例（用较短一侧做分母，避免长文本稀释）。 */
function bigramCoverage(content, forgotten) {
  const left = bigramSet(content);
  const right = bigramSet(forgotten);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of right) if (left.has(token)) shared += 1;
  return shared / right.size;
}

/* ------------------------------- 回合抽取 ------------------------------- */

/** 这些来源的 user 消息是插件/宿主注入的上下文，不是用户说的话。 */
export const INJECTED_SOURCE_KINDS = Object.freeze([
  'feiyu-memory',
  'feiyu-memory-recall',
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'compact-checkpoint',
  'compaction',
  'model-selection',
  'user-approval',
  'memory',
  'system-reminder',
  // 2C-4：IM 插件的引用/通知也是注入型 user/message，不是用户发言。
  'plugin:dsh-im',
]);

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/**
 * 只抽取「用户自己说的」回合。
 *
 * 与 curator.extractTurns 的区别：那个函数面向运行时事件（data.turn 齐全），
 * 这里面向落盘会话（user/message 的 data 只有 role/content/source），
 * 并且过滤掉记忆快照、运行时上下文、技能目录等注入消息——否则回填会把
 * 系统提示词当成用户偏好写进记忆。
 */
export function extractDeepTurns(events) {
  const ordered = [...(events ?? [])].filter((event) => Number.isInteger(event?.seq)).sort((a, b) => a.seq - b.seq);
  const turns = new Map();
  const excluded = new Set(INJECTED_SOURCE_KINDS);
  let currentTurn = 0;
  // turnFromEvent=true 表示 currentTurn 已由 turn/start 的 data.turn 指定，
  // 此时同回合的 user/message 不能再次自增（旧实现会整体偏移 +1）。
  let turnFromEvent = false;
  let lastRole = null;
  const ensure = (turn) => {
    if (!turns.has(turn)) turns.set(turn, { turn, startSeq: null, endSeq: null, startTime: null, endTime: null, reason: '', messages: [] });
    return turns.get(turn);
  };
  for (const event of ordered) {
    const data = event?.data ?? {};
    if (event.type === 'turn/start') {
      const turn = Number(data.turn);
      if (Number.isInteger(turn) && turn > 0) {
        currentTurn = turn;
      } else {
        currentTurn += 1;
      }
      // turn/start 本身就是回合边界：同回合的 user/message 复用 currentTurn，
      // 只有完全没有 turn/start 的会话才按用户消息自增。
      turnFromEvent = true;
      const item = ensure(currentTurn);
      item.startSeq = item.startSeq === null ? event.seq : Math.min(item.startSeq, event.seq);
      item.startTime = item.startTime === null ? event.time ?? null : Math.min(item.startTime, event.time ?? item.startTime);
      lastRole = null;
      continue;
    }
    if (event.type === 'user/message') {
      const sourceKind = String(data.source?.kind ?? data.message?.source?.kind ?? 'user');
      if (excluded.has(sourceKind)) continue;
      const text = textOfContent(data.content ?? data.message?.content).trim();
      if (!text) continue;
      let turn = Number(data.turn);
      if (!Number.isInteger(turn) || turn <= 0) {
        if (turnFromEvent) {
          turn = currentTurn || 1;
        } else {
          if (lastRole !== 'user') currentTurn = Math.max(currentTurn, 0) + 1;
          turn = currentTurn || 1;
        }
      }
      currentTurn = Math.max(currentTurn, turn);
      const item = ensure(turn);
      if (item.startSeq === null) item.startSeq = event.seq;
      item.startTime = item.startTime === null ? event.time ?? null : Math.min(item.startTime, event.time ?? item.startTime);
      item.messages.push({ role: 'user', seq: event.seq, text, source: sourceKind });
      lastRole = 'user';
      continue;
    }
    if (event.type === 'assistant/message') {
      const text = textOfContent(data.message?.content ?? data.content).trim();
      if (!text) continue;
      let turn = Number(data.turn);
      if (!Number.isInteger(turn) || turn <= 0) turn = currentTurn || 1;
      const item = ensure(turn);
      if (item.startSeq === null) item.startSeq = event.seq;
      item.messages.push({ role: 'assistant', seq: event.seq, text, source: 'assistant' });
      item.endSeq = event.seq;
      item.endTime = event.time ?? null;
      lastRole = 'assistant';
      continue;
    }
    if (event.type === 'turn/end') {
      const turn = Number(data.turn);
      const item = turns.get(Number.isInteger(turn) && turn > 0 ? turn : currentTurn);
      if (item) {
        item.endSeq = event.seq;
        item.endTime = event.time ?? null;
        item.reason = String(data.reason?.kind ?? data.reason ?? 'completed');
      }
      continue;
    }
  }
  return [...turns.values()]
    .filter((item) => item.messages.some((message) => message.role === 'user'))
    .map((item) => {
      const text = item.messages.map((message) => `${message.role === 'user' ? 'USER' : 'ASSISTANT'}: ${message.text}`).join('\n');
      return {
        ...item,
        startSeq: item.startSeq ?? item.messages[0]?.seq ?? 0,
        endSeq: item.endSeq ?? item.messages.at(-1)?.seq ?? 0,
        text,
        bytes: byteLength(text),
      };
    })
    .sort((a, b) => a.startSeq - b.startSeq || a.turn - b.turn);
}

/* ------------------------------- 提示词与输入 ------------------------------- */

export const DEEP_SYSTEM_PROMPT = [
  '你是私人工作区的长期记忆分析师。任务：从对话中提取“值得长久记住的东西”，并按固定分类归档。',
  '',
  '规则：',
  '1. 只记录用户（USER）表达的事实、偏好、情绪、经历、关系、约定与边界；助手自己的生成内容不能当成主事实，除非用户明确确认。',
  '2. 允许一段对话产出多条不同分类的记忆；也允许只产出 1 条或 0 条。不要为了填满分类而编造。',
  '3. 记录要完整：事件要有背景、前因后果、情感变化与相关细节；不要压成一句干巴巴的结论。',
  '4. 有情感意义的小事、特殊称呼、玩笑、原话与相处细节也要记，即使没有工作价值、只出现过一次。',
  '5. 明确区分事实与推断：evidenceType=fact 表示用户明说过；evidenceType=inference 表示你根据语气/行为推断的性格、价值观或情感需求，必须写 inferenceBasis（依据）与 confidence（0~1）。',
  '6. 不得虚构经历；不得把一时的情绪固化成永久人格（近期情绪用 recent.* 分类）。',
  '7. 已经是旧信息、被新说法覆盖的，用 op="update" 指向 targetId，并把旧条目列进 supersedes。',
  '8. 密码、令牌、密钥、验证码等秘密信息一律不写。',
  '9. 引用用户原话时用 quote 字段，必须能在给定对话里逐字找到，不得改写。',
  '',
  '分类只能取以下二级分类 ID：',
  taxonomyChoices(),
  '',
  '输出必须是单个 JSON 对象，不要 Markdown 代码围栏，不要解释文字。结构：',
  '{',
  '  "memories": [',
  '    {',
  '      "op": "add" | "update",',
  '      "targetId": "mem-xxxxxxxx（仅 update 时给）",',
  '      "category": "二级分类 ID",',
  '      "content": "完整记忆正文（2~6 句，含背景/经过/情感/细节）",',
  '      "summary": "一句话概述（≤60 字）",',
  '      "tags": ["标签"],',
  '      "importance": 0|1|2|3,',
  '      "affect": 0|1|2|3|4|5,',
  '      "evidenceType": "fact" | "inference",',
  '      "inferenceBasis": "推断依据（inference 时必填）",',
  '      "confidence": 0.0~1.0,',
  '      "quote": "用户原话",',
  '      "related": ["mem-xxxxxxxx"],',
  '      "supersedes": "mem-xxxxxxxx（可选）"',
  '    }',
  '  ],',
  '  "memoir": [',
  '    {',
  '      "title": "回忆标题（≤40 字）",',
  '      "at": "发生时间 ISO 或对话中的日期",',
  '      "background": "背景",',
  '      "course": "经过（可含原话）",',
  '      "followup": "后续发展（没有就留空）",',
  '      "quote": "用户原话",',
  '      "affect": 0~5,',
  '      "related": ["mem-xxxxxxxx"]',
  '    }',
  '  ],',
  '  "links": [{ "from": "mem-xxxxxxxx", "to": "mem-xxxxxxxx" }],',
  '  "invalidate": [{ "id": "mem-xxxxxxxx", "reason": "为什么失效" }]',
  '}',
].join('\n');

function memoryCatalogLine(entry) {
  const node = entry.category ? categoryPath(entry.category) : '未分类';
  return `- ${entry.id} · ${node} · 重要度${entry.importance ?? 1} · 情感${normalizeAffect(entry.affect)} · ${String(entry.createdAt ?? '').slice(0, 10)} · ${oneLine(entry.summary ?? '', 70)}`;
}

function memoirCatalogLine(item) {
  return `- ${item.id} · ${String(item.at ?? '').slice(0, 10)} · ${oneLine(item.title ?? '', 50)}${(item.related ?? []).length ? ` · 关联 ${item.related.join(',')}` : ''}`;
}

/**
 * 构造增量提取输入。
 * @param {{sessionId?:string, turns?:Array, summary?:string, entries?:Array, memoir?:Array, budgetBytes?:number, budgetTokens?:number}} input
 */
function deepMessageLine(message) {
  const part = Number(message?.partTotal) > 1 ? ` [分段 ${message.part}/${message.partTotal}]` : '';
  return `${message.role === 'user' ? '用户' : '助手'}${part}：${message.text}`;
}

function splitDeepTextSegments(text, maxChars = 1500) {
  const chars = Array.from(String(text ?? ''));
  if (chars.length <= maxChars) return [String(text ?? '')];
  const parts = [];
  for (let index = 0; index < chars.length; index += maxChars) parts.push(chars.slice(index, index + maxChars).join(''));
  return parts;
}

/** 2C-4：把可能超出单次输入的 Deep 切片按消息/长消息分段；游标只在所有分段成功后推进。 */
export function splitDeepSlice(slice, options = {}) {
  const targetTokens = Math.max(512, Math.min(3000, Number(options.deepMaxTokens ?? 12000) / 3));
  const parts = [];
  let current = null;
  const flush = () => {
    if (current && current.length > 0) {
      const turns = [];
      for (const item of current) {
        let target = turns.find((turn) => turn.turn === item.turn.turn);
        if (!target) {
          target = { ...item.turn, messages: [], text: '', bytes: 0 };
          turns.push(target);
        }
        target.messages.push(item.message);
        target.text = target.messages.map(deepMessageLine).join('\n');
        target.bytes = byteLength(target.text);
      }
      parts.push(turns);
    }
    current = null;
  };
  for (const turn of slice ?? []) {
    for (const message of turn.messages ?? []) {
      const segments = splitDeepTextSegments(message.text, 1500);
      segments.forEach((text, index) => {
        const segment = { ...message, text, part: index + 1, partTotal: segments.length };
        const tokens = estimateTokens(`${deepMessageLine(segment)}\n`);
        if (current && current.tokens + tokens > targetTokens) flush();
        if (!current) { current = []; current.tokens = 0; }
        current.push({ turn, message: segment });
        current.tokens += tokens;
      });
    }
  }
  flush();
  return parts.length > 0 ? parts : [slice ?? []];
}

export function buildExtractInput(input = {}) {
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const conversation = turns.map((turn) => {
    const body = (turn.messages ?? []).map(deepMessageLine).join('\n');
    return `### turn ${turn.turn}\n${body}`;
  }).join('\n\n');
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const memoir = Array.isArray(input.memoir) ? input.memoir : [];
  const summary = String(input.summary ?? '').trim();
  const budgetBytes = Math.max(4000, Number(input.budgetBytes ?? 48000));
  const parts = [
    '## 本次新增对话',
    conversation || '（无）',
    '',
    '## 已有长期记忆（参考，不要重复抄写）',
    summary ? truncateUtf8(summary, Math.floor(budgetBytes * 0.22)) : '（暂无）',
    '',
    '## 已有短期记忆目录',
    entries.length > 0 ? entries.map(memoryCatalogLine).join('\n') : '（暂无）',
    '',
    '## 已有共同回忆录目录',
    memoir.length > 0 ? memoir.map(memoirCatalogLine).join('\n') : '（暂无）',
    '',
    '请输出 JSON。',
  ];
  return fitTextToBudget(parts.join('\n'), {
    maxBytes: budgetBytes,
    maxTokens: Math.max(2000, Number(input.budgetTokens ?? 12000)),
    suffix: '\n（输入因预算截断）',
  });
}

/**
 * 2.4.2 周期整合（单阶段）提示词：只做语义重复检查、明确更正/替代判断与关联建立，允许无变化。
 * 不生成共同回忆录、不重写长期画像、不补写背景、不扩充无关记忆。
 */
export const DEEP_CONSOLIDATE_BATCH_SYSTEM_PROMPT = [
  '你是「糸 · Ito Memory」的短期记忆维护器。给你一批新增的短期记忆和少量相关旧记忆，只做三件事：',
  '1. 语义重复检查：找出表达同一事实的条目（不同日期发生的相似经历不是重复，不要合并）。',
  '2. 前后矛盾与明确更正：只有当新记忆明确说明旧说法已经变化/被更正时，才标为 correction，并给出理由；证据不足的冲突不要裁决。',
  '3. 建立关联：为彼此相关（同一话题、同一事件、因果、偏好演变）的记忆建立关联。',
  '规则：',
  '- 不改写、不删除、不合并任何原始记忆；不写共同回忆录；不补写长期画像；不要为了“有产出”而捏造关联。',
  '- 输入中的 C 表示归档候选，只读；不要对 C 发起关联或更正/替代。C=归档，A=活跃。',
  '- ID 必须来自输入中出现的记忆编号；每条理由 ≤ 60 字，使用中文。',
  '- 没有需要处理的内容时返回 {"noChanges":true,"duplicates":[],"corrections":[],"associations":[]}。',
  '- 只输出一个 JSON 对象，不要 Markdown 代码块，不要解释：',
  '{"noChanges":false,"duplicates":[{"ids":["mem-xxxxxxxx","mem-yyyyyyyy"],"reason":"重复说明"}],"corrections":[{"oldId":"mem-xxxxxxxx","newId":"mem-yyyyyyyy","reason":"新记忆明确更正了旧说法的依据","explicit":true}],"associations":[{"from":"mem-xxxxxxxx","to":"mem-yyyyyyyy","reason":"关联理由"}]}',
  '- corrections 只有在 explicit=true 且理由指出新记忆中的明确表述时才会被采纳；其余冲突只记录为建议。',
].join('\n');

/** 批次输入预算默认值（候选旧记忆条数 / 总输入字节）。 */
export const DEFAULT_CONSOLIDATION_CANDIDATE_MAX = 20;
export const DEFAULT_CONSOLIDATION_INPUT_MAX_BYTES = 24000;

/**
 * 构造单阶段整合输入：本批新增记忆全文 + 有限的相关旧记忆候选，受字节/token 预算约束。
 * 不读取长期摘要、共同回忆录目录或整个活跃库。
 *
 * 2.4.2 修订：任务说明固定保留；本批新增优先于历史候选；预算不足时先删候选，
 * 再按统一上限裁剪正文。返回的 included*Ids 是实际进入模型输入的 ID，调用方只能
 * 完成这些记录，不能用“选入批次的 ID”代替。
 */
const MIN_CONSOLIDATION_CONTENT_BYTES = 160;
const CONSOLIDATION_TASK = '按系统提示只输出 JSON（duplicates / corrections / associations / noChanges）。';

export function buildConsolidateBatchInput(input = {}) {
  const batch = Array.isArray(input.batch) ? input.batch : [];
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const maxBytes = Math.max(2000, Number(input.maxBytes ?? DEFAULT_CONSOLIDATION_INPUT_MAX_BYTES));
  const maxTokens = Math.max(500, Number(input.maxTokens ?? 12000));
  const render = (entry, layer, contentCap) => {
    const meta = [String(entry.createdAt ?? '').slice(0, 10), (entry.tags ?? []).join(','), entry.category, layer].filter(Boolean).join(' · ');
    const original = String(entry.content ?? '').replace(/\r\n?/g, '\n').trim();
    const cap = Math.max(0, Number(contentCap) || 0);
    const shown = byteLength(original) <= cap ? original : truncateUtf8(original, cap, '…');
    return [`- [${entry.id}] ${meta}`, `  概述：${oneLine(entry.summary ?? '', 160)}`, `  正文：${shown || '（无正文）'}`].join('\n');
  };
  const assemble = (batchItems, candidateItems, batchCap, candidateCap) => {
    const lines = [`## 本批新增记忆（${batchItems.length} 条）`, ...batchItems.map((entry) => render(entry, '', batchCap))];
    if (candidateItems.length > 0) {
      lines.push('', `## 相关旧记忆候选（${candidateItems.length} 条，仅供参考，可能并不相关；A=活跃 C=归档；归档候选只读）`,
        ...candidateItems.map((entry) => render(entry, entry.status === 'active' && !entry.archivedAt ? 'A' : 'C', candidateCap)));
    }
    lines.push('', '## 任务', CONSOLIDATION_TASK);
    return lines.join('\n');
  };
  const fits = (text) => byteLength(text) <= maxBytes && estimateTokens(text) <= maxTokens;
  const maxContentBytes = (list) => list.reduce((max, entry) => Math.max(max, byteLength(String(entry.content ?? '').replace(/\r\n?/g, '\n').trim())), 0);

  // 1) 先保证本批：使用最小正文预算，按顺序保留能放下的前缀。
  let includedBatch = [...batch];
  while (includedBatch.length > 0 && !fits(assemble(includedBatch, [], MIN_CONSOLIDATION_CONTENT_BYTES, 0))) includedBatch.pop();
  if (includedBatch.length === 0) {
    const text = assemble([], [], 0, 0);
    return {
      text,
      batch: batch.length,
      candidates: 0,
      bytes: byteLength(text),
      truncated: batch.length > 0,
      includedBatchIds: [],
      includedCandidateIds: [],
      omittedBatchIds: batch.map((entry) => entry.id),
      omittedCandidateIds: candidates.map((entry) => entry.id),
      batchContentCapBytes: 0,
      candidateContentCapBytes: 0,
    };
  }

  // 2) 用剩余预算尽量放大本批每条的正文预算。
  const batchMax = maxContentBytes(includedBatch);
  let batchCap = Math.min(batchMax, MIN_CONSOLIDATION_CONTENT_BYTES);
  if (batchMax > batchCap) {
    let low = batchCap;
    let high = batchMax;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(assemble(includedBatch, [], mid, 0))) low = mid;
      else high = mid - 1;
    }
    batchCap = low;
  }

  // 3) 历史候选只使用本批之后的剩余预算；先逐一加入最小表示，再放大正文。
  const includedCandidates = [];
  for (const candidate of candidates) {
    if (!fits(assemble(includedBatch, [...includedCandidates, candidate], batchCap, MIN_CONSOLIDATION_CONTENT_BYTES))) break;
    includedCandidates.push(candidate);
  }
  let candidateCap = 0;
  if (includedCandidates.length > 0) {
    const candidateMax = maxContentBytes(includedCandidates);
    candidateCap = Math.min(candidateMax, MIN_CONSOLIDATION_CONTENT_BYTES);
    if (candidateMax > candidateCap) {
      let low = candidateCap;
      let high = candidateMax;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(assemble(includedBatch, includedCandidates, batchCap, mid))) low = mid;
        else high = mid - 1;
      }
      candidateCap = low;
    }
  }

  const text = assemble(includedBatch, includedCandidates, batchCap, candidateCap);
  const includedBatchIds = includedBatch.map((entry) => entry.id);
  const includedCandidateIds = includedCandidates.map((entry) => entry.id);
  const includedBatchSet = new Set(includedBatchIds);
  const includedCandidateSet = new Set(includedCandidateIds);
  return {
    text,
    batch: batch.length,
    candidates: includedCandidates.length,
    bytes: byteLength(text),
    truncated: includedBatch.length < batch.length || includedCandidates.length < candidates.length
      || includedBatch.some((entry) => byteLength(String(entry.content ?? '')) > batchCap)
      || includedCandidates.some((entry) => byteLength(String(entry.content ?? '')) > candidateCap),
    includedBatchIds,
    includedCandidateIds,
    omittedBatchIds: batch.filter((entry) => !includedBatchSet.has(entry.id)).map((entry) => entry.id),
    omittedCandidateIds: candidates.filter((entry) => !includedCandidateSet.has(entry.id)).map((entry) => entry.id),
    batchContentCapBytes: batchCap,
    candidateContentCapBytes: candidateCap,
  };
}

/**
 * 校验单阶段整合输出：根结构、字段类型、ID 必须实际进入模型输入。
 * 自动关联至少一端是本批新增；自动更正/替代必须由本批新增指向更早的记录。
 * explicit=true 只是必要条件之一，不能绕过来源、方向、删除和既有替代关系检查。
 * 不修改原文，只产生非破坏性操作。
 */
const CONSOLIDATION_ROOT_KEYS = new Set(['noChanges', 'duplicates', 'corrections', 'associations']);
export const MAX_DUPLICATE_GROUP_IDS = 32;

export function validateConsolidationBatchPlan(parsed, knownIds, options = {}) {
  const known = knownIds instanceof Set ? knownIds : new Set(Array.isArray(knownIds) ? knownIds : []);
  const maxOps = Math.max(1, Number(options.maxOps ?? 16));
  const batchList = options.batchIds
    ? [...options.batchIds]
    : [...known];
  const batchSet = new Set(batchList);
  const batchOrder = new Map(batchList.map((id, index) => [id, index]));
  const entryTimes = options.entryTimes instanceof Map ? options.entryTimes : new Map(Object.entries(options.entryTimes ?? {}));
  const plan = { valid: false, noChanges: false, duplicates: [], corrections: [], associations: [], suggestions: [], errors: [] };
  const fail = () => { plan.valid = false; return plan; };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    plan.errors.push('整合输出根节点必须是 JSON 对象');
    return fail();
  }
  for (const key of Object.keys(parsed)) {
    if (!CONSOLIDATION_ROOT_KEYS.has(key)) plan.errors.push(`未知根字段：${key}`);
  }
  if (typeof parsed.noChanges !== 'boolean') plan.errors.push('noChanges 必须是布尔值');
  const arrays = {};
  for (const key of ['duplicates', 'corrections', 'associations']) {
    if (parsed[key] !== undefined && !Array.isArray(parsed[key])) {
      plan.errors.push(`${key} 必须是数组`);
      arrays[key] = [];
    } else {
      arrays[key] = parsed[key] ?? [];
    }
  }
  if (plan.errors.length > 0) return fail();
  const hasRawOps = arrays.duplicates.length + arrays.corrections.length + arrays.associations.length;
  if (parsed.noChanges === true) {
    if (hasRawOps > 0) plan.errors.push('noChanges:true 与 operations 同时存在');
    if (hasRawOps === 0) {
      plan.noChanges = true;
      plan.valid = true;
    }
    return plan;
  }
  if (hasRawOps === 0) {
    plan.errors.push('noChanges:false 但没有任何操作');
    return fail();
  }
  if (hasRawOps > maxOps) plan.errors.push(`操作总数超出单批上限 ${maxOps}`);
  const validId = (id) => typeof id === 'string' && known.has(id);
  const reasonOf = (value, label) => {
    if (value === undefined) return '';
    if (typeof value !== 'string') { plan.errors.push(`${label}.reason 必须是字符串`); return ''; }
    return oneLine(value, 120);
  };
  const timeOf = (id) => {
    const value = entryTimes.get(id);
    const ms = Number(value);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  };

  for (const group of arrays.duplicates) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) { plan.errors.push('duplicates 项必须是对象'); continue; }
    if (!Array.isArray(group.ids)) { plan.errors.push('duplicates.ids 必须是数组'); continue; }
    const ids = [];
    for (const id of group.ids) {
      if (!validId(id)) { plan.errors.push(`duplicates 引用未知或不在输入中的 ID：${String(id)}`); continue; }
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length !== group.ids.length) plan.errors.push('duplicates.ids 含重复或非法 ID');
    if (ids.length < 2) { plan.errors.push('duplicates 至少需要两个不同 ID'); continue; }
    if (ids.length > MAX_DUPLICATE_GROUP_IDS) { plan.errors.push(`duplicates 单组超过 ${MAX_DUPLICATE_GROUP_IDS} 条`); continue; }
    plan.duplicates.push({ ids, reason: reasonOf(group.reason, 'duplicates') });
  }

  for (const item of arrays.corrections) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { plan.errors.push('corrections 项必须是对象'); continue; }
    if (typeof item.oldId !== 'string' || typeof item.newId !== 'string') { plan.errors.push('correction.oldId/newId 必须是字符串'); continue; }
    if (!validId(item.oldId) || !validId(item.newId)) { plan.errors.push(`correction 引用未知或不在输入中的 ID：${item.oldId}→${item.newId}`); continue; }
    if (typeof item.explicit !== 'boolean' && item.explicit !== undefined) { plan.errors.push('correction.explicit 必须是布尔值'); continue; }
    const reason = reasonOf(item.reason, 'corrections');
    if (item.oldId === item.newId) continue;
    const oldTime = timeOf(item.oldId);
    const newTime = timeOf(item.newId);
    const oldOrder = batchOrder.get(item.oldId);
    const newOrder = batchOrder.get(item.newId);
    let direction = '';
    if (oldTime > 0 && newTime > 0) {
      if (oldTime > newTime) direction = 'direction';
      else if (oldTime === newTime) {
        if (oldOrder !== undefined && newOrder !== undefined) direction = oldOrder < newOrder ? '' : 'direction';
        else direction = 'ambiguous-time';
      }
    } else if (oldOrder !== undefined && newOrder !== undefined) {
      direction = oldOrder < newOrder ? '' : 'direction';
    } else {
      direction = 'ambiguous-time';
    }
    if (direction) {
      plan.suggestions.push({ oldId: item.oldId, newId: item.newId, reason, cause: direction });
      continue;
    }
    if (!batchSet.has(item.newId)) {
      plan.suggestions.push({ oldId: item.oldId, newId: item.newId, reason, cause: 'new-not-in-batch' });
      continue;
    }
    if (item.explicit !== true || !reason) {
      plan.suggestions.push({ oldId: item.oldId, newId: item.newId, reason, cause: item.explicit === true ? 'no-reason' : 'not-explicit' });
      continue;
    }
    plan.corrections.push({ oldId: item.oldId, newId: item.newId, reason });
  }

  for (const item of arrays.associations) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { plan.errors.push('associations 项必须是对象'); continue; }
    if (typeof item.from !== 'string' || typeof item.to !== 'string') { plan.errors.push('association.from/to 必须是字符串'); continue; }
    if (!validId(item.from) || !validId(item.to)) { plan.errors.push(`association 引用未知或不在输入中的 ID：${item.from}→${item.to}`); continue; }
    const reason = reasonOf(item.reason, 'associations');
    if (item.from === item.to) continue;
    if (!batchSet.has(item.from) && !batchSet.has(item.to)) {
      plan.suggestions.push({ from: item.from, to: item.to, reason, cause: 'no-batch-endpoint' });
      continue;
    }
    plan.associations.push({ from: item.from, to: item.to, reason });
  }

  if (plan.errors.length === 0) {
    const executableOrRecorded = plan.duplicates.length + plan.corrections.length + plan.associations.length + plan.suggestions.length;
    if (executableOrRecorded === 0) plan.errors.push('没有可执行或可记录的有效操作');
  }
  plan.valid = plan.errors.length === 0;
  return plan;
}

// 仅周期整合要求完整响应，避免从数组、损坏响应或多段结果中截取对象。
function parseBatchResponse(text) {
  const raw = String(text ?? '').trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(raw);
  try {
    const value = JSON.parse(fence ? fence[1] : raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

// 排除 related、validity 等计划自身会改写的字段，允许补齐第二步。
function planSourceHash(entry) {
  return sha256(JSON.stringify([entry.content, entry.summary, entry.category, entry.tags, entry.createdAt]));
}

export function extractDeepJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidates = [fenced?.[1], raw];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      const value = JSON.parse(candidate.slice(start, end + 1));
      if (value && typeof value === 'object') return value;
    } catch {
      // 继续尝试其他候选。
    }
  }
  return null;
}

/* ------------------------------- ops 校验 ------------------------------- */

function normalizeIdList(value) {
  return [...new Set((Array.isArray(value) ? value : []).filter((id) => /^mem-[0-9a-f]{8}$/.test(String(id))))];
}

/** 校验并保留回溯/模型给出的证据坐标（会话、回合、seq、原话）。 */
function normalizeEvidence(raw) {
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') continue;
    const sessionId = oneLine(String(item.sessionId ?? item.session ?? ''), 120);
    const turn = Number.parseInt(String(item.turn ?? ''), 10);
    const seqStart = Number.parseInt(String(item.seqStart ?? item.seq ?? ''), 10);
    const seqEnd = Number.parseInt(String(item.seqEnd ?? item.seq ?? ''), 10);
    const quote = oneLine(String(item.quote ?? ''), 400);
    if (!sessionId || !Number.isInteger(turn) || turn < 1) continue;
    if (!Number.isInteger(seqStart) || seqStart < 0) continue;
    if (!Number.isInteger(seqEnd) || seqEnd < seqStart) continue;
    if (!quote) continue;
    out.push({ sessionId, turn, seqStart, seqEnd, quote });
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * 校验并规范化模型给出的记忆操作。
 * 不做 IO：调用方提供 knownIds / forgottenTexts 作为上下文。
 * @param {object} parsed
 * @param {{knownIds?:Set<string>, now?:Date, forgottenTexts?:string[], maxOps?:number, maxContentBytes?:number}} context
 */
export function validateDeepOps(parsed, context = {}) {
  const knownIds = context.knownIds instanceof Set ? context.knownIds : new Set(context.knownIds ?? []);
  const forgottenTexts = (context.forgottenTexts ?? []).filter((text) => String(text).trim().length >= 8);
  // v2.2：优先使用带来源/时间/近似指纹的遗忘记录，退回纯文本（旧调用方式保持兼容）。
  const forgottenRecords = Array.isArray(context.forgottenRecords) && context.forgottenRecords.length > 0
    ? context.forgottenRecords
    : forgottenTexts.map((text) => ({ text }));
  const similarityThreshold = Math.max(0.2, Math.min(0.95, Number(context.forgetSimilarityThreshold ?? 0.55)));
  const maxOps = Math.max(1, Number(context.maxOps ?? 16));
  const maxContentBytes = Math.max(400, Number(context.maxContentBytes ?? 12000));
  const errors = [];
  const memories = [];
  const memoir = [];
  const links = [];
  const invalidate = [];

  /** 证据是否明显晚于遗忘时间、且不来自被遗忘内容自身的来源 → 视为重新表达。 */
  const isReexpression = (record, evidence, observedAt) => {
    const at = Date.parse(String(record?.at ?? '')) || 0;
    const observed = Date.parse(String(observedAt ?? '')) || 0;
    const origin = record?.origin ?? null;
    if (origin && Array.isArray(evidence) && evidence.length > 0) {
      const same = evidence.some((item) => String(item?.sessionId ?? '') === String(origin.sessionId ?? '') && Number(item?.turn) === Number(origin.turn));
      if (same) return false;
    }
    return observed > 0 && at > 0 && observed > at;
  };

  const rejectForgotten = (content, evidence, observedAt) => {
    for (const record of forgottenRecords) {
      const text = String(record?.text ?? '');
      const contains = text.length >= 8 && content.includes(text);
      const covered = text.length >= 8 && bigramCoverage(content, text) >= 0.6;
      const near = Array.isArray(record?.bg) && record.bg.length > 0
        ? sketchOverlap(bigramSketch(content), record.bg) >= similarityThreshold
        : false;
      if (!contains && !covered && !near) continue;
      if (isReexpression(record, evidence, observedAt)) continue;
      return true;
    }
    return false;
  };

  for (const raw of Array.isArray(parsed?.memories) ? parsed.memories : []) {
    if (memories.length >= maxOps) { errors.push('memories 超过本次上限，已截断'); break; }
    if (!raw || typeof raw !== 'object') { errors.push('memories 项不是对象'); continue; }
    const op = String(raw.op ?? 'add').toLowerCase();
    if (!MEMORY_OP_VALUES.has(op)) { errors.push(`未知 op=${op}`); continue; }
    const content = String(raw.content ?? '').trim();
    if (!content) { errors.push('记忆正文为空'); continue; }
    if (byteLength(content) > maxContentBytes) { errors.push('记忆正文超长'); continue; }
    try { assertNoSecrets(content); } catch (error) { errors.push(String(error?.message ?? error)); continue; }
    if (op === 'update' && !knownIds.has(String(raw.targetId ?? ''))) {
      errors.push(`update 目标 ${raw.targetId ?? '(空)'} 不存在`);
      continue;
    }
    if (rejectForgotten(content, raw.evidence, raw.observedAt)) { errors.push('内容与已遗忘记忆高度重合，拒绝写入'); continue; }
    const evidenceType = normalizeEvidenceType(raw.evidenceType);
    const inferenceBasis = oneLine(String(raw.inferenceBasis ?? ''), 300);
    if (evidenceType === 'inference' && !inferenceBasis) {
      errors.push('推断类记忆缺少 inferenceBasis');
      continue;
    }
    let category = normalizeCategory(raw.category);
    if (!category) {
      category = classifyText({ text: content, tags: raw.tags }).id;
    }
    if (!category) { errors.push('分类无法识别'); continue; }
    const affect = normalizeAffect(raw.affect);
    const quote = oneLine(String(raw.quote ?? ''), 400);
    if (quote) {
      try { assertNoSecrets(quote); } catch (error) { errors.push(String(error?.message ?? error)); continue; }
    }
    const supersedes = /^mem-[0-9a-f]{8}$/.test(String(raw.supersedes ?? '')) ? String(raw.supersedes) : '';
    memories.push({
      op,
      targetId: op === 'update' ? String(raw.targetId) : '',
      category,
      content,
      summary: oneLine(raw.summary ? String(raw.summary) : content, 120),
      tags: Array.isArray(raw.tags) ? raw.tags.map((tag) => oneLine(tag, 24)).filter(Boolean).slice(0, 8) : [],
      importance: Math.max(0, Math.min(3, Number.parseInt(String(raw.importance ?? 1), 10) || 0)),
      affect,
      evidenceType,
      inferenceBasis,
      confidence: normalizeConfidence(raw.confidence),
      quote,
      related: normalizeIdList(raw.related),
      supersedes,
      validity: 'current',
      // v2.1 修复：证据坐标与观察时间必须透传，否则 memory_trace 无法定位原文、时间线会变成回溯时间。
      evidence: normalizeEvidence(raw.evidence),
      observedAt: String(raw.observedAt ?? '').trim(),
    });
  }

  for (const raw of Array.isArray(parsed?.memoir) ? parsed.memoir : []) {
    if (!raw || typeof raw !== 'object') continue;
    const title = oneLine(String(raw.title ?? ''), 80);
    if (!title) { errors.push('回忆条目缺少标题'); continue; }
    const course = String(raw.course ?? '').trim();
    const background = String(raw.background ?? '').trim();
    if (!course && !background) { errors.push(`回忆 ${title} 缺少背景与经过`); continue; }
    try { assertNoSecrets(`${title}\n${background}\n${course}`); } catch (error) { errors.push(String(error?.message ?? error)); continue; }
    memoir.push({
      title,
      at: String(raw.at ?? '').trim(),
      background,
      course,
      followup: String(raw.followup ?? '').trim(),
      quote: oneLine(String(raw.quote ?? ''), 400),
      affect: normalizeAffect(raw.affect),
      related: normalizeIdList(raw.related),
    });
  }

  for (const raw of Array.isArray(parsed?.links) ? parsed.links : []) {
    const from = String(raw?.from ?? '');
    const to = String(raw?.to ?? '');
    if (!knownIds.has(from) || !knownIds.has(to) || from === to) continue;
    links.push({ from, to });
  }

  for (const raw of Array.isArray(parsed?.invalidate) ? parsed.invalidate : []) {
    const id = String(raw?.id ?? '');
    if (!knownIds.has(id)) continue;
    invalidate.push({ id, reason: oneLine(raw?.reason ?? '深度整合判定失效', 160) });
  }

  return { ops: { memories, memoir, links, invalidate }, errors };
}

/* ------------------------------- 规则提取（降级与回填） ------------------------------- */

const OPERATIONAL_RE = /(排障|排查|报错|错误|失败|修复|bug|路径|目录|文件夹|端口|命令|脚本|参数|配置|按钮|坐标|DPI|UIA|窗口|截图|安装|装好|部署|启动|运行|点击|复制|粘贴|下载|上传|执行策略|PowerShell|BOM|JSON|代理|磁盘|崩溃|闪退|兼容|文件名|双前缀|最大化|清理|版本号|模型设置|环境|工具链|出图|图生图|提示词|参考图|画师串|codex|NovelAI|image-gen|token|API|接口|日志|缓存|端口|线程)/i;
const DURABLE_RE = /(喜欢|讨厌|习惯|偏好|在乎|在意|重视|想要|希望|决定|约定|说好|以后|每次|不许|不要|别提|边界|底线|讨厌被|受不了|记得|第一次|一起|陪我|叫我|喊你|爱你|想你了|害怕|焦虑|累|难过|开心|烦|压力|考试|实验|挂科|补考|重修|朋友|室友|家人|计划|打算|愿望|梦想)/;
const QUESTION_ONLY_RE = /^[？?。！!\s]*$|^(为什么|怎么|如何|能不能|可不可以|是不是|要不要)[^。！？]*[？?]$/;
// 文档/提示词片段：以 Markdown 结构或文件名开头的句子，回填与规则提取都不能当成个人事实。
const DOC_FRAGMENT_RE = /(^[#>\-*|+\s]|`|\b[\w-]+\.md\b|AGENTS\.md|SKILL\.md)/i;
const MAX_USER_MESSAGE_CHARS = 1500;
// 元讨论（在聊记忆系统/插件/接口/测试通知本身）不是关于用户的长期事实。
const META_RE = /(记忆系统|记忆库|插件|接口|测试通知|委托要求|设置页|人设文件|AGENTS|快照|长期记忆|短期记忆|索引)/;

function splitSentences(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/(?<=[。！？!?；;\n])/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

function isoFromTurn(turn, fallback) {
  const ms = Number(turn?.startTime);
  if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  return fallback;
}

/**
 * 规则提取：不依赖模型，用于历史回填与 LLM 不可用时的降级。
 * 只抽取用户明确说过的句子，把它们按分类归档；不做推断。
 * @param {{sessionId:string, turns:Array, now?:Date, existingContents?:Set<string>, maxItems?:number, memoirMinSignals?:number}} input
 */
export function ruleExtractTurns(input = {}) {
  const sessionId = String(input.sessionId ?? '');
  const now = input.now instanceof Date ? input.now : new Date();
  const existing = input.existingContents instanceof Set ? input.existingContents : new Set(input.existingContents ?? []);
  const maxItems = Math.max(1, Number(input.maxItems ?? 24));
  const memoirMinSignals = Math.max(1, Number(input.memoirMinSignals ?? 2));
  const memories = [];
  const memoir = [];
  const errors = [];
  let scanned = 0;

  for (const turn of input.turns ?? []) {
    const userMessages = (turn.messages ?? []).filter((message) => message.role === 'user');
    for (const message of userMessages) {
      // 整条粘贴的长文档（人设/规范/代码）不参与句子级抽取。
      if (String(message.text ?? '').length > MAX_USER_MESSAGE_CHARS) continue;
      for (const sentence of splitSentences(message.text)) {
        scanned += 1;
        const text = sentence.trim();
        if (text.length < 8 || text.length > 400) continue;
        if (QUESTION_ONLY_RE.test(text)) continue;
        // 问句本身不是记忆（"有你喜欢的模型吗？"）——除非它同时是明确的情感表达。
        if (/[？?]\s*$/.test(text) && scoreSignificance({ content: text }).total < 4) continue;
        if (DOC_FRAGMENT_RE.test(text)) continue;
        // 元讨论除非同时带有明显情感/关系信号，否则不进记忆与回忆录。
        if (META_RE.test(text) && scoreSignificance({ content: text }).total < 3) continue;
        const significance = scoreSignificance({ content: text });
        // 共同回忆候选独立于「结构化记忆」门槛：只要是有纪念/陪伴/约定的片刻就记下。
        const candidate = scoreMemoirCandidate({ text });
        const strongSignal = candidate.matched.some((label) => label !== '情感表达');
        const memoirQualified = (candidate.score >= memoirMinSignals || strongSignal)
          // 纯链接分享没有情感内容，不当成共同回忆。
          && !(/https?:\/\//.test(text) && significance.affect === 0);
        const memoirFingerprint = sha256(`memoir|${text}`);
        if (memoirQualified && memoir.length < 8 && !existing.has(memoirFingerprint)) {
          existing.add(memoirFingerprint);
          memoir.push({
            title: oneLine(text, 40),
            at: isoFromTurn(turn, now.toISOString()),
            background: `来自 ${sessionId} 第 ${turn.turn} 轮对话。`,
            course: text,
            followup: '',
            quote: text,
            // 被选为共同回忆本身就说明有分量：情感分至少记 2。
            affect: Math.min(5, Math.max(2, significance.affect + (candidate.score >= 3 ? 1 : 0))),
            related: [],
            sourceTurn: { sessionId, turn: Number(turn.turn) || 1 },
          });
        }
        if (!DURABLE_RE.test(text)) continue;
        // 运维流水要排除，除非同时带有强烈的关系/情感信号。
        const emotional = significance.total >= 4;
        if (OPERATIONAL_RE.test(text) && !emotional) continue;
        const fingerprint = sha256(text);
        if (existing.has(fingerprint)) continue;
        if (memories.length >= maxItems) break;
        const classification = classifyText({ text });
        if (!classification.id) continue;
        existing.add(fingerprint);
        const importance = significance.level === 'high' ? 3 : significance.level === 'medium' ? 2 : 1;
        memories.push({
          op: 'add',
          targetId: '',
          category: classification.id,
          content: text,
          summary: oneLine(text, 90),
          tags: [categoryPath(classification.id).split(' / ').pop(), '回填'],
          importance,
          affect: Math.min(5, significance.affect),
          evidenceType: 'fact',
          inferenceBasis: '',
          confidence: 100,
          quote: text,
          related: [],
          supersedes: '',
          validity: 'current',
          evidence: [{
            sessionId,
            turn: Number(turn.turn) || 1,
            seqStart: Number(message.seq) || 0,
            seqEnd: Number(message.seq) || 0,
            quote: text,
          }],
          observedAt: isoFromTurn(turn, now.toISOString()),
        });
      }
    }
  }
  return { ops: { memories, memoir, links: [], invalidate: [] }, errors, scanned };
}

/* ------------------------------- 服务 ------------------------------- */

const CONSOLIDATION_RECORD_ID_RE = /^mem-[0-9a-f]{8}$/;

/**
 * 统一整理 consolidation 状态：批次记录优先于旧的 deferred/batchFailures 队首计数。
 * 旧版 deferred 只含 ID，迁移为延期批次记录（自动预算置满，只允许手动重试）。
 */
function normalizeConsolidationState(input, batchSize = 15) {
  const c = input && typeof input === 'object' ? input : {};
  c.schema = 3;
  c.queue = Array.isArray(c.queue) ? c.queue.filter((id) => CONSOLIDATION_RECORD_ID_RE.test(String(id))) : [];
  c.deferred = Array.isArray(c.deferred) ? c.deferred.filter((id) => CONSOLIDATION_RECORD_ID_RE.test(String(id))) : [];
  c.appliedOps = c.appliedOps && typeof c.appliedOps === 'object' ? c.appliedOps : {};
  c.batchFailures = c.batchFailures && typeof c.batchFailures === 'object' ? c.batchFailures : {};
  const records = [];
  const usedIds = new Set();
  const usedKeys = new Set();
  const normalizeRecord = (raw, defaults = {}) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const ids = [];
    for (const id of Array.isArray(raw.ids) ? raw.ids : []) {
      const value = String(id);
      if (!CONSOLIDATION_RECORD_ID_RE.test(value) || usedIds.has(value) || ids.includes(value)) continue;
      ids.push(value);
    }
    if (ids.length === 0) return null;
    const phase = raw.phase === 'apply' && raw.plan && typeof raw.plan === 'object' ? 'apply' : 'model';
    const autoRequests = Math.max(0, Math.min(99, Math.trunc(Number(raw.autoRequests ?? defaults.autoRequests ?? 0)) || 0));
    const manualRequests = Math.max(0, Math.min(9999, Math.trunc(Number(raw.manualRequests ?? defaults.manualRequests ?? 0)) || 0));
    const autoEligible = raw.autoEligible === true;
    const deferred = raw.deferred === true || (phase === 'model' && autoRequests >= 2);
    let key = String(raw.key ?? '').trim();
    if (!key || usedKeys.has(key)) key = `batch-${sha256(`${ids.join(',')}|${raw.createdAt ?? ''}|${records.length}`).slice(0, 16)}`;
    usedKeys.add(key);
    const record = {
      key,
      ids,
      phase,
      plan: phase === 'apply' ? raw.plan : null,
      planInput: raw.planInput && typeof raw.planInput === 'object' ? {
        batchIds: Array.isArray(raw.planInput.batchIds) ? raw.planInput.batchIds.filter((id) => CONSOLIDATION_RECORD_ID_RE.test(String(id))) : [],
        hashes: raw.planInput.hashes ?? {},
        candidateIds: Array.isArray(raw.planInput.candidateIds) ? raw.planInput.candidateIds.filter((id) => CONSOLIDATION_RECORD_ID_RE.test(String(id))) : [],
      } : null,
      autoRequests,
      manualRequests,
      autoEligible,
      deferred,
      origin: String(raw.origin ?? defaults.origin ?? 'auto'),
      quotaCharged: raw.quotaCharged === true,
      nextRetryAt: raw.nextRetryAt ? String(raw.nextRetryAt) : null,
      lastError: raw.lastError && typeof raw.lastError === 'object' ? raw.lastError : null,
      createdAt: String(raw.createdAt ?? defaults.createdAt ?? new Date().toISOString()),
      updatedAt: String(raw.updatedAt ?? raw.createdAt ?? new Date().toISOString()),
    };
    for (const id of ids) usedIds.add(id);
    return record;
  };
  for (const raw of Array.isArray(c.batches) ? c.batches : []) {
    const record = normalizeRecord(raw);
    if (record) records.push(record);
  }
  // 旧版 deferred 是扁平 ID 列表：按 batchSize 恢复成延期批次，保留 ID，不自动重试。
  const legacyDeferred = c.deferred.filter((id) => !usedIds.has(id));
  if (legacyDeferred.length > 0) {
    const size = Math.max(1, Number(batchSize) || 15);
    for (let index = 0; index < legacyDeferred.length; index += size) {
      const ids = legacyDeferred.slice(index, index + size);
      const record = normalizeRecord({
        ids,
        phase: 'model',
        autoRequests: 2,
        deferred: true,
        autoEligible: false,
        origin: 'legacy-deferred',
        quotaCharged: true,
        lastError: { code: 'LEGACY_DEFERRED', message: '旧版延期批次，需手动重试', at: new Date().toISOString() },
      });
      if (record) records.push(record);
    }
    c.deferred = [];
  }
  c.batches = records;
  // 已认领的 ID 不再留在未认领队列。
  const claimed = new Set(records.flatMap((record) => record.ids));
  c.queue = c.queue.filter((id) => !claimed.has(id));
  c.batchFailures = {};
  return c;
}

function emptyState() {
  return {
    version: DEEP_VERSION,
    schema: DEEP_SCHEMA,
    updatedAt: null,
    cursors: {},
    processed: {},
    totals: { turns: 0, memories: 0, updated: 0, merged: 0, memoir: 0, memoirLinks: 0, links: 0, invalidated: 0, expired: 0, runs: 0, consolidated: 0, failed: 0 },
    runs: [],
    consolidation: { lastRunAt: null, lastEntryCount: 0, runsToday: 0, day: '', schema: 3, queue: [], deferred: [], batches: [], addCursor: null, batchesToday: { day: '', count: 0 }, lastBatch: null, appliedOps: {} },
    reasoning: null,
    // v2.1.2：持久化补偿队列（按切片），与 processed 指纹解耦。
    tasks: {},
    // v2.2：队列溢出容器。未完成任务超过上限时移动到这里，绝不丢弃；
    // 补偿调度会同时读取 tasks 与 taskOverflow，完成后按 key 回写。
    taskOverflow: [],
    diagnostics: { currentError: null, lastSuccessAt: null, lastSuccessRoute: null, history: [] },
    lastError: '',
    backfill: null,
  };
}

/**
 * 深度记忆服务：增量提取与周期整合。
 */
export class DeepMemoryService {
  /**
   * @param {{store:object, memoir:object, curator:object, config:Record<string,unknown>, logger?:object, sessionQuery?:object, privateWorkspace?:string, now?:()=>Date}} options
   */
  constructor(options = {}) {
    if (!options.store) throw new TypeError('DeepMemoryService: store 必填');
    this.store = options.store;
    this.memoir = options.memoir ?? null;
    this.curator = options.curator ?? null;
    this.config = { ...DEFAULT_DEEP_CONFIG, ...(options.config ?? {}) };
    this.logger = options.logger;
    this.sessionQuery = options.sessionQuery ?? null;
    this.privateWorkspace = options.privateWorkspace ?? '';
    this.now = options.now ?? (() => new Date());
    this.stateFile = path.join(this.store.memoryDir, 'deepmem.json');
    this.lockFile = path.join(this.store.memoryDir, 'deepmem.lock');
    this.state = emptyState();
    this._writeChain = Promise.resolve();
    this._running = null;
    this.timer = null;
    this.lastRunResult = null;
  }

  async init() {
    await this._readState();
    // 2.4.2：首次启用时在 init 阶段建立新增基线（以当前 journal 末尾为准，不回放历史），
    // 之后 store.add 的真实新增才进入待整合队列。
    await this._syncAddQueue().catch(() => {});
    return this;
  }

  async _readState() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
      this.state = { ...emptyState(), ...parsed, totals: { ...emptyState().totals, ...(parsed.totals ?? {}) }, consolidation: { ...emptyState().consolidation, ...(parsed.consolidation ?? {}) } };
    this.state.consolidation = normalizeConsolidationState(this.state.consolidation, this._batchSize());
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        await fs.copyFile(this.stateFile, path.join(this.store.memoryDir, `deepmem.corrupt-${stamp}.json`)).catch(() => {});
        this.logger?.warn?.(`[dsh-memory-feiyu] deepmem.json 损坏，已隔离并重建：${String(error?.message ?? error)}`);
      }
      this.state = emptyState();
    }
    this.state.cursors = this.state.cursors && typeof this.state.cursors === 'object' ? this.state.cursors : {};
    this.state.processed = this.state.processed && typeof this.state.processed === 'object' ? this.state.processed : {};
    // v2.1.2：任务队列与诊断状态迁移（幂等）。
    this.state.tasks = this.state.tasks && typeof this.state.tasks === 'object' ? this.state.tasks : {};
    // v2.2：溢出容器（未完成任务溢出后仍可恢复）。
    this.state.taskOverflow = Array.isArray(this.state.taskOverflow) ? this.state.taskOverflow : [];
    const diagnostics = this.state.diagnostics && typeof this.state.diagnostics === 'object' ? this.state.diagnostics : null;
    if (!diagnostics) {
      const history = [];
      if (this.state.lastError) {
        history.push({
          code: 'LEGACY_ERROR',
          message: String(this.state.lastError).slice(0, 400),
          at: this.state.updatedAt ?? null,
          route: null,
          legacy: true,
        });
      }
      this.state.diagnostics = { currentError: null, lastSuccessAt: this.state.lastSuccessAt ?? null, lastSuccessRoute: null, history };
    }
    this.state.diagnostics.history = Array.isArray(this.state.diagnostics.history) ? this.state.diagnostics.history.slice(-20) : [];
    // 崩溃恢复：running 视为可重试（保留 attempts），不重复计费。
    let recovered = 0;
    const recover = (task) => {
      if (task?.llmStatus !== 'running') return false;
      task.llmStatus = 'retryable';
      task.nextRetryAt = new Date(Date.now() + 60_000).toISOString();
      task.lastError = { ...(task.lastError ?? {}), code: task.lastError?.code ?? 'INTERRUPTED', message: '任务在运行中被中断，已恢复为可重试' };
      return true;
    };
    for (const task of Object.values(this.state.tasks)) {
      if (recover(task)) recovered += 1;
    }
    for (const task of this.state.taskOverflow) {
      if (recover(task)) recovered += 1;
    }
    if (recovered > 0) await this._writeState({ tasks: this.state.tasks, taskOverflow: this.state.taskOverflow }).catch(() => {});
    return this.state;
  }

  _writeState(patch = {}, options = {}) {
    this.state = { ...this.state, ...patch, version: DEEP_VERSION, updatedAt: new Date().toISOString() };
    // processed 只保留最近 40000 条，防止状态文件无限膨胀。
    const keys = Object.keys(this.state.processed ?? {});
    if (keys.length > 40000) {
      const keep = new Set(keys.slice(-40000));
      this.state.processed = Object.fromEntries(Object.entries(this.state.processed).filter(([key]) => keep.has(key)));
    }
    const text = `${JSON.stringify(this.state, null, 2)}\n`;
    const run = this._writeChain.then(async () => {
      const tmp = path.join(this.store.memoryDir, `.deepmem.json.${process.pid}.${Date.now()}.tmp`);
      await fs.writeFile(tmp, text, 'utf8');
      await fs.rename(tmp, this.stateFile);
    });
    // 队列链自己吞掉错误，避免一次失败阻塞后续写入；关键调用方可通过 strict 拿到失败。
    this._writeChain = run.catch(() => {});
    if (options.strict) return run;
    return run.catch((error) => this.logger?.warn?.(`[dsh-memory-feiyu] deepmem.json 写入失败: ${String(error?.message ?? error)}`));
  }

  /** 关键 consolidation 状态提交：失败时回滚内存状态并把错误抛给调用方。 */
  async _commitConsolidation(next, statePatch = {}) {
    const previous = this.state.consolidation;
    const previousTop = {};
    for (const key of Object.keys(statePatch)) previousTop[key] = this.state[key];
    try {
      await this._writeState({ consolidation: next, ...statePatch }, { strict: true });
      return { ok: true };
    } catch (error) {
      this.state.consolidation = previous;
      for (const [key, value] of Object.entries(previousTop)) this.state[key] = value;
      this.logger?.warn?.(`[dsh-memory-feiyu] deepmem.json 写入失败: ${String(error?.message ?? error)}`);
      return { ok: false, error };
    }
  }

  async _lock() {
    const now = Date.now();
    try {
      const stat = await fs.stat(this.lockFile);
      if (now - stat.mtimeMs < 20 * 60_000) return false;
      await fs.rm(this.lockFile, { force: true });
    } catch { /* 没有锁 */ }
    try {
      await fs.writeFile(this.lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  }

  async _unlock() {
    await fs.rm(this.lockFile, { force: true }).catch(() => {});
  }

  _stamp() {
    return this.now().toISOString();
  }

  /** 当前后台路由（兼容 routeProvider / 静态 route 两种注入方式）。 */
  _currentRoute() {
    const curator = this.curator;
    if (typeof curator?.effectiveRoute === 'function') {
      try { return curator.effectiveRoute(); } catch { return null; }
    }
    if (typeof curator?.routeProvider === 'function') {
      try { return curator.routeProvider(); } catch { return null; }
    }
    return curator?.route ?? null;
  }

  /** 当前模型路由标识，用于按 provider/model 隔离推理强度记忆与失败退避。 */
  _routeKey() {
    const route = this._currentRoute();
    return route?.provider && route?.model ? `${route.provider}/${route.model}` : '';
  }

  /** 本次调用是否应该带推理强度（模型已明确拒绝过就不再重复发送）。 */
  _effortForRoute() {
    const configured = String(this.config.deepReasoningEffort ?? 'low').toLowerCase();
    if (!['low', 'medium', 'high'].includes(configured)) return undefined;
    const memo = this.state?.reasoning;
    if (memo && memo.key === this._routeKey() && memo.effortSupported === false) return undefined;
    return configured;
  }

  /** 记录模型不接受推理强度，后续调用直接省略该参数（按 provider/model 隔离）。 */
  async _noteEffortSupport(error) {
    const message = String(error?.message ?? error ?? '');
    if (!/does not support reasoning effort|UNSUPPORTED_REASONING_EFFORT/i.test(message)) return;
    const key = this._routeKey();
    if (!key) return;
    if (this.state.reasoning?.key === key && this.state.reasoning?.effortSupported === false) return;
    this.state.reasoning = { key, effortSupported: false, observed: message.slice(0, 200), at: this._stamp() };
    await this._writeState({ reasoning: this.state.reasoning }).catch(() => {});
    this.logger?.warn?.(`[dsh-memory-feiyu] 模型 ${key} 不接受 reasoningEffort，后续深度任务将省略该参数`);
  }

  /* --------------------- 触发判断 --------------------- */

  /** 找出所有根会话里尚未深度分析的完整回合。 */
  async pending() {
    if (!this.sessionQuery?.listSessions || !this.sessionQuery?.readSession) {
      return { ok: false, reason: 'session-query-unavailable', sessions: [], pendingTurns: 0 };
    }
    const records = await this.sessionQuery.listSessions();
    const headers = [];
    for (const record of records ?? []) {
      if (isRootWorkspaceSession(record?.header, this.privateWorkspace)) headers.push(record.header);
    }
    headers.sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)));
    const sessions = [];
    let pendingTurns = 0;
    for (const header of headers) {
      try {
        const loaded = await this.sessionQuery.readSession(header.id);
        if (!loaded?.events) continue;
        const allTurns = extractDeepTurns(loaded.events);
        // 游标兼容：旧游标按 lastSeq 推导"已覆盖到哪个用户消息"，不再用回合号/endSeq 硬比。
        const cursor = resolveSessionCursor(this.state.cursors[header.id], allTurns);
        const turns = allTurns.filter((turn) => lastUserSeqOf(turn) > cursor.lastUserSeq);
        if (turns.length === 0) continue;
        sessions.push({ header: loaded.header ?? header, events: loaded.events, turns, cursor });
        pendingTurns += turns.length;
      } catch (error) {
        this.logger?.warn?.(`[dsh-memory-feiyu] 读取会话 ${header.id} 失败：${String(error?.message ?? error)}`);
      }
    }
    return { ok: true, sessions, pendingTurns };
  }

  _runsThisHour() {
    const since = Date.now() - 3_600_000;
    return (this.state.runs ?? []).filter((run) => Date.parse(run.at ?? '') >= since).length;
  }

  async dueIncremental() {
    if (this.config.deepEnabled === false || this.config.deepIncrementalEnabled === false) {
      return { due: false, reason: 'disabled' };
    }
    if (this._runsThisHour() >= Number(this.config.deepRunsPerHour ?? 2)) {
      return { due: false, reason: 'hourly-limit' };
    }
    const last = this.state.runs?.at?.(-1) ?? null;
    if (last) {
      const elapsed = Date.now() - Date.parse(last.at ?? 0);
      if (elapsed < Number(this.config.deepCooldownMs ?? 0)) return { due: false, reason: 'cooldown' };
    }
    const threshold = Math.max(1, Number(this.config.deepMinPendingTurns ?? 3));
    const counter = Number(this.state.pendingTurns ?? 0);
    // 会话扫描要读会话文件，成本高：计数没到阈值时最多每 15 分钟扫一次，
    // 用来补上「别的工作区会话/上次运行失败」留下的待处理回合。
    const scanIntervalMs = Math.max(60_000, Number(this.config.deepPendingScanMs ?? 900_000));
    const lastScan = Number(this.state.lastPendingScan ?? 0);
    if (counter < threshold && Date.now() - lastScan < scanIntervalMs) {
      return { due: false, reason: 'below-threshold', pendingTurns: counter, threshold };
    }
    void this._writeState({ lastPendingScan: Date.now() }).catch(() => {});
    const info = await this.pending();
    if (!info.ok) return { due: false, reason: info.reason };
    if (Number(this.state.pendingTurns ?? 0) !== info.pendingTurns) {
      this.state.pendingTurns = info.pendingTurns;
      await this._writeState({ pendingTurns: info.pendingTurns }).catch(() => {});
    }
    if (info.pendingTurns < threshold) return { due: false, reason: 'below-threshold', pendingTurns: info.pendingTurns, threshold };
    return { due: true, reason: 'threshold', pendingTurns: info.pendingTurns, sessions: info.sessions.length };
  }

  /** 每轮结束时的轻量计数；真正的模型分析由 schedule/dueIncremental 触发。 */
  onTurnEnd() {
    const pending = Number(this.state.pendingTurns ?? 0) + 1;
    this.state.pendingTurns = pending;
    void this._writeState({ pendingTurns: pending }).catch(() => {});
  }

  /* --------------------- 增量提取 --------------------- */

  /**
   * 处理一个会话：按 deepTurnsPerCall 切片，逐片提取并落库。
   * 幂等：同一 (sessionId, turn) 的处理哈希一致时直接跳过。
   * @param {{sessionId:string, events?:Array, turns?:Array, engine?:'llm'|'rule', maxSlices?:number}} input
   */
  async ingestSession(input = {}) {
    const sessionId = String(input.sessionId ?? '');
    if (!sessionId) throw new TypeError('ingestSession: sessionId 必填');
    const engine = input.engine === 'rule' ? 'rule' : 'llm';
    const allTurns = Array.isArray(input.turns) ? input.turns : extractDeepTurns(input.events ?? []);
    const resolved = resolveSessionCursor(this.state.cursors[sessionId], allTurns);
    const turns = allTurns.filter((turn) => lastUserSeqOf(turn) > resolved.lastUserSeq);
    const sliceSize = Math.max(1, Number(this.config.deepTurnsPerCall ?? 6));
    const maxSlices = Math.max(1, Number(input.maxSlices ?? 8));
    const slices = [];
    for (let index = 0; index < turns.length && slices.length < maxSlices; index += sliceSize) {
      slices.push(turns.slice(index, index + sliceSize));
    }
    const result = { sessionId, engine, slices: 0, turns: 0, added: 0, updated: 0, memoir: 0, memoirLinks: 0, skipped: 0, errors: [], lastTurn: resolved.lastTurn, legacyCursor: resolved.derived };
    for (const slice of slices) {
      const sliceHash = sha256(slice.map((turn) => `${turn.turn}:${sha256(turn.text ?? '')}`).join('|'));
      const key = `${sessionId}:${slice[0].turn}-${slice.at(-1).turn}`;
      if (this.state.processed[key] === sliceHash) { result.skipped += 1; continue; }
      const parts = splitDeepSlice(slice, { deepMaxTokens: this.config.deepMaxTokens });
      const applied = { added: 0, updated: 0, merged: 0, memoir: 0, memoirLinks: 0, skipped: 0, errors: [] };
      for (const partTurns of parts) {
        const part = await this._processSlice({ sessionId, turns: partTurns, engine });
        applied.added += Number(part.added ?? 0);
        applied.updated += Number(part.updated ?? 0);
        applied.merged += Number(part.merged ?? 0);
        applied.memoir += Number(part.memoir ?? 0);
        applied.memoirLinks += Number(part.memoirLinks ?? 0);
        applied.skipped += Number(part.skipped ?? 0);
        applied.errors.push(...(part.errors ?? []));
      }
      result.slices += 1;
      result.turns += slice.length;
      result.added += applied.added;
      result.updated += applied.updated;
      result.memoir += applied.memoir;
      result.memoirLinks += Number(applied.memoirLinks ?? 0);
      result.errors.push(...applied.errors);
      this.state.processed[key] = sliceHash;
      result.lastTurn = slice.at(-1).turn;
      // v2.1.2：游标升级为 schema2（用户消息水位），并保留旧游标用于审计。
      const lastUserSeq = lastUserSeqOf(slice.at(-1));
      this.state.cursors[sessionId] = {
        schema: DEEP_SCHEMA,
        lastTurn: slice.at(-1).turn,
        lastUserSeq,
        lastScannedSeq: lastEventSeqOf(slice.at(-1)),
        ...(resolved.derived && !this.state.cursors[sessionId]?.migratedFrom
          ? { migratedFrom: { lastTurn: resolved.evidence?.oldLastTurn ?? null, lastSeq: resolved.evidence?.oldLastSeq ?? null, at: this._stamp(), mode: 'derived-lastSeq' } }
          : {}),
        updatedAt: this._stamp(),
      };
      await this._writeState({ cursors: this.state.cursors, processed: this.state.processed });
    }
    if (result.turns > 0) {
      const totals = { ...this.state.totals, turns: (this.state.totals?.turns ?? 0) + result.turns };
      await this._writeState({ totals });
    }
    return result;
  }

  async _processSlice({ sessionId, turns, engine }) {
    const [active, summary, memoirItems] = await Promise.all([
      this.store.listActive(),
      this.store.readSummary(),
      this.memoir ? this.memoir.list() : Promise.resolve([]),
    ]);
    const knownIds = new Set(active.map((entry) => entry.id));
    const forgottenRecords = this.store.longTermForgotten?.() ?? [];
    const context = {
      knownIds,
      forgottenTexts: forgottenRecords.map((item) => item.text ?? '').filter(Boolean),
      forgottenRecords,
      forgetSimilarityThreshold: Number(this.config.forgetSimilarityThreshold ?? 0.55),
      maxOps: Number(this.config.deepMaxOpsPerCall ?? 16),
      maxContentBytes: Number(this.config.deepMaxContentBytes ?? 12000),
    };

    let parsed = null;
    let analysisEngine = 'rule';
    let llmFailure = null;
    if (engine === 'llm') {
      const llm = await this._extractWithLlm({ sessionId, turns, summary, active, memoirItems });
      if (llm.parsed) {
        parsed = llm.parsed;
        analysisEngine = 'llm';
      } else {
        // 只有模型真正产出可解析 JSON 才算"已做过大模型分析"；
        // 其余情况（无路由/超时/空文本/截断/JSON 解析失败/供应商错误）明确降级并记录。
        llmFailure = llm.failure ?? { code: 'LLM_UNKNOWN', message: 'unknown' };
      }
    }
    if (!parsed) {
      const existing = new Set(active.map((entry) => sha256(entry.content)));
      const rule = ruleExtractTurns({
        sessionId,
        turns,
        now: this.now(),
        existingContents: existing,
        maxItems: context.maxOps,
        memoirMinSignals: Number(this.config.deepMemoirMinSignals ?? 2),
      });
      parsed = rule.ops;
      if (analysisEngine !== 'llm') analysisEngine = engine === 'llm' ? 'rule-fallback' : 'rule';
    }
    // v2.2：先补证据坐标，再做遗忘/删除校验——否则"重新表达放行"没有时间与来源可比。
    this._attachSliceEvidence(parsed, sessionId, turns);
    const { ops, errors } = validateDeepOps(parsed, context);
    const applied = await this.applyOps(ops, {
      reason: analysisEngine === 'llm' ? 'deep-extract' : analysisEngine === 'rule-fallback' ? 'deep-extract-fallback' : 'deep-extract-rule',
      analysisEngine,
      llmFailure,
    });
    // v2.1.2：记录切片级任务状态，规则降级进入补偿队列，模型成功/明确空结果标记完成。
    await this._recordSliceTask({
      sessionId,
      turns,
      engine,
      analysisEngine,
      llmFailure,
      applied,
      emptyResult: analysisEngine === 'llm' && (ops.memories ?? []).length === 0 && (ops.memoir ?? []).length === 0,
    }).catch((error) => this.logger?.warn?.(`[dsh-memory-feiyu] 任务状态写入失败: ${String(error?.message ?? error)}`));
    return {
      ...applied,
      analysisEngine,
      llmFailure,
      errors: [
        ...errors,
        ...(llmFailure ? [`LLM ${llmFailure.code}: ${oneLine(llmFailure.message ?? '', 160)}`] : []),
        ...applied.errors,
      ],
    };
  }

  /** 模型没给 evidence/observedAt 时，用切片的用户消息补齐（只补坐标，不改正文）。 */
  _attachSliceEvidence(ops, sessionId, turns) {
    const users = [];
    for (const turn of turns ?? []) {
      for (const message of turn.messages ?? []) {
        if (message.role !== 'user') continue;
        users.push({ turn: turn.turn, seq: Number(message.seq) || 0, text: String(message.text ?? ''), startTime: turn.startTime ?? null });
      }
    }
    if (users.length === 0) return;
    for (const op of ops?.memories ?? []) {
      if (Array.isArray(op.evidence) && op.evidence.length > 0) continue;
      const quote = String(op.quote ?? '').trim();
      const hit = (quote && users.find((item) => item.text.includes(quote))) || users[0];
      op.evidence = [{
        sessionId,
        turn: hit.turn,
        seqStart: hit.seq,
        seqEnd: hit.seq,
        quote: (quote || hit.text).slice(0, 400),
      }];
      if (!op.observedAt && Number.isFinite(Number(hit.startTime)) && Number(hit.startTime) > 0) {
        op.observedAt = new Date(Number(hit.startTime)).toISOString();
      }
    }
  }

  /* --------------------- 补偿队列（v2.1.2） --------------------- */

  _taskKey(sessionId, fromTurn, toTurn) {
    return `${sessionId}:${fromTurn}-${toTurn}`;
  }

  _backoffFor(attempts) {
    const n = Math.max(1, Number(attempts) || 1);
    return Math.min(COMPENSATION_BACKOFF_MAX_MS, COMPENSATION_BACKOFF_BASE_MS * 2 ** (n - 1));
  }

  /**
   * v2.2：队列整理。
   *
   * 规则（与"未完成任务不得被无痕丢弃"对应）：
   * 1. 先清理**已完成**任务（ok / legacy-rule / rule-only / dropped-*），保留最近 MAX_FINISHED_TASKS 条；
   * 2. 未完成（pending / retryable / paused / running）超过 MAX_TASKS 时，不丢弃，移动到持久化溢出容器；
   * 3. running 不移动（正在跑，移动会丢状态）；
   * 4. 任何清理/溢出都写诊断，可审计。
   */
  _tidyTasks() {
    const all = { ...(this.state.tasks ?? {}) };
    const overflow = Array.isArray(this.state.taskOverflow) ? [...this.state.taskOverflow] : [];
    const finishedStatus = new Set(['ok', 'legacy-rule', 'rule-only', 'dropped-source', 'dropped-deleted']);
    const finished = [];
    const unfinished = [];
    for (const [key, task] of Object.entries(all)) {
      (finishedStatus.has(String(task?.llmStatus)) ? finished : unfinished).push([key, task]);
    }
    // 1) 已完成：按更新时间保留最近的一批
    finished.sort((a, b) => String(b[1]?.updatedAt ?? '').localeCompare(String(a[1]?.updatedAt ?? '')));
    const prunedFinished = Math.max(0, finished.length - MAX_FINISHED_TASKS);
    const keptFinished = finished.slice(0, MAX_FINISHED_TASKS);
    // 2) 未完成：超过上限的移入溢出容器（最旧的先移；running 跳过）
    const movable = unfinished
      .filter(([, task]) => task?.llmStatus !== 'running')
      .sort((a, b) => String(a[1]?.nextRetryAt ?? a[1]?.updatedAt ?? '').localeCompare(String(b[1]?.nextRetryAt ?? b[1]?.updatedAt ?? '')));
    const keepUnfinished = [...unfinished];
    const movedOut = [];
    while (keepUnfinished.length > MAX_TASKS && movable.length > 0) {
      const victim = movable.shift();
      const index = keepUnfinished.findIndex(([key]) => key === victim[0]);
      if (index < 0) continue;
      keepUnfinished.splice(index, 1);
      movedOut.push([victim[0], { ...victim[1], overflowedAt: this._stamp() }]);
    }
    const nextTasks = Object.fromEntries([...keepUnfinished, ...keptFinished]);
    const overflowMap = new Map(overflow.map((task) => [task.key ?? `${task.sessionId}:${task.fromTurn}-${task.toTurn}`, task]));
    for (const [key, task] of movedOut) overflowMap.set(key, { ...task, key });
    // 溢出容器里的任务完成后由 runCompensation 移除；这里只做容量保护，仍然不丢未完成的。
    this.state.tasks = nextTasks;
    this.state.taskOverflow = [...overflowMap.values()];
    if (prunedFinished > 0 || movedOut.length > 0) {
      const summary = {
        prunedFinished,
        overflowed: movedOut.length,
        unfinished: keepUnfinished.length,
        overflowTotal: this.state.taskOverflow.length,
        at: this._stamp(),
      };
      this.state.taskStats = { ...(this.state.taskStats ?? {}), lastTidy: summary, prunedFinishedTotal: (this.state.taskStats?.prunedFinishedTotal ?? 0) + prunedFinished, overflowedTotal: (this.state.taskStats?.overflowedTotal ?? 0) + movedOut.length };
      void this._noteDiagnostic({
        kind: 'warn',
        code: movedOut.length > 0 ? 'TASK_OVERFLOW' : 'TASK_PRUNED_FINISHED',
        message: JSON.stringify(summary),
      }).catch(() => {});
    }
    return this.state.tasks;
  }

  /** 任务全集（队列 + 溢出），供补偿调度使用。 */
  _allTasks() {
    const map = new Map();
    for (const [key, task] of Object.entries(this.state.tasks ?? {})) map.set(key, task);
    for (const task of this.state.taskOverflow ?? []) {
      const key = task?.key ?? this._taskKey(task?.sessionId, task?.fromTurn, task?.toTurn);
      if (!map.has(key)) map.set(key, task);
    }
    return [...map.entries()];
  }

  /** 把任务写回它所在容器（队列或溢出）。 */
  _saveTask(task) {
    const key = task?.key ?? this._taskKey(task?.sessionId, task?.fromTurn, task?.toTurn);
    const inOverflow = (this.state.taskOverflow ?? []).some((item) => (item?.key ?? this._taskKey(item?.sessionId, item?.fromTurn, item?.toTurn)) === key);
    if (inOverflow) {
      this.state.taskOverflow = (this.state.taskOverflow ?? []).map((item) => ((item?.key ?? this._taskKey(item?.sessionId, item?.fromTurn, item?.toTurn)) === key ? task : item));
    } else {
      this.state.tasks = { ...(this.state.tasks ?? {}), [key]: task };
    }
    this._tidyTasks();
  }

  /** 移除任务（完成后从两个容器里删掉）。 */
  _removeTask(key) {
    const tasks = { ...(this.state.tasks ?? {}) };
    delete tasks[key];
    this.state.tasks = tasks;
    this.state.taskOverflow = (this.state.taskOverflow ?? []).filter((item) => (item?.key ?? this._taskKey(item?.sessionId, item?.fromTurn, item?.toTurn)) !== key);
  }

  /** 记录/更新一个切片的处理状态。 */
  async _recordSliceTask({ sessionId, turns, engine, analysisEngine, llmFailure, applied, emptyResult }) {
    if (!Array.isArray(turns) || turns.length === 0) return null;
    const key = this._taskKey(sessionId, turns[0].turn, turns.at(-1).turn);
    const existing = this.state.tasks?.[key] ?? null;
    const now = this._stamp();
    const base = {
      key,
      sessionId,
      fromTurn: turns[0].turn,
      toTurn: turns.at(-1).turn,
      lastUserSeq: lastUserSeqOf(turns.at(-1)),
      sliceHash: sha256(turns.map((turn) => `${turn.turn}:${sha256(turn.text ?? '')}`).join('|')),
      updatedAt: now,
      createdAt: existing?.createdAt ?? now,
      entryIds: applied?.ids ?? [],
      memoirCount: applied?.memoir ?? 0,
    };
    let task;
    if (analysisEngine === 'llm') {
      task = {
        ...base,
        llmStatus: 'ok',
        attempts: Number(existing?.attempts ?? 0),
        emptyResult: emptyResult === true,
        lastSuccessAt: now,
        lastError: null,
        nextRetryAt: null,
      };
    } else if (analysisEngine === 'rule-fallback') {
      const attempts = Number(existing?.attempts ?? 0) + 1;
      const paused = attempts >= MAX_COMPENSATION_ATTEMPTS;
      task = {
        ...base,
        llmStatus: paused ? 'paused' : 'retryable',
        attempts,
        lastError: {
          code: String(llmFailure?.code ?? 'LLM_FAILED'),
          message: String(llmFailure?.message ?? '').slice(0, 300),
          at: now,
          route: llmFailure?.route ?? null,
        },
        nextRetryAt: paused ? null : new Date(Date.now() + this._backoffFor(attempts)).toISOString(),
      };
    } else if (engine === 'rule') {
      // 历史规则回填：只登记为 legacy，绝不自动加入补偿队列。
      task = { ...base, llmStatus: 'legacy-rule', legacy: true, attempts: 0, lastError: null, nextRetryAt: null };
    } else {
      task = { ...base, llmStatus: 'rule-only', attempts: 0, lastError: null, nextRetryAt: null };
    }
    this.state.tasks = { ...(this.state.tasks ?? {}), [key]: task };
    this._tidyTasks();
    await this._writeState({ tasks: this.state.tasks, taskOverflow: this.state.taskOverflow });
    return task;
  }

  /** 找出到期的补偿任务（队列 + 溢出容器）。 */
  _dueCompensationTasks(now = Date.now()) {
    return this._allTasks()
      .map(([key, task]) => ({ ...task, key: task?.key ?? key }))
      .filter((task) => ['pending', 'retryable'].includes(task?.llmStatus))
      .filter((task) => !task.nextRetryAt || Date.parse(task.nextRetryAt) <= now)
      .sort((a, b) => String(a.nextRetryAt ?? '').localeCompare(String(b.nextRetryAt ?? '')));
  }

  /**
   * v2.2：补偿执行前重新检查来源是否仍允许处理。
   * 会话被删除、不可读、或不再是本工作区的根会话时，任务标记 dropped-source 并记录诊断，
   * 不再拿旧坐标去重新写入记忆。
   */
  async _sourceStillAllowed(sessionId) {
    if (!this.sessionQuery?.listSessions || !this.sessionQuery?.readSession) return { allowed: true, reason: 'no-query' };
    try {
      const records = await this.sessionQuery.listSessions();
      const header = (records ?? []).map((record) => record?.header).find((item) => item?.id === sessionId);
      if (!header) return { allowed: false, reason: 'session-missing' };
      // 判定不了归属时（老会话没有 cwd 字段 / 未配置工作区）保守放行，交给 readSession 兜底。
      if (!header.cwd || !this.privateWorkspace) return { allowed: true, reason: 'undetermined' };
      if (!isRootWorkspaceSession(header, this.privateWorkspace)) return { allowed: false, reason: 'not-root-workspace' };
      return { allowed: true, reason: 'ok' };
    } catch (error) {
      return { allowed: true, reason: `list-failed:${String(error?.message ?? error).slice(0, 60)}` };
    }
  }

  /**
   * 运行补偿：对规则降级过的切片重新做模型分析。
   * 幂等、有上限、失败退避；模型成功但无新增条目记为 ok/emptyResult。
   */
  async runCompensation(options = {}) {
    const max = Math.max(1, Number(options.max ?? MAX_COMPENSATION_PER_RUN));
    if (!this.sessionQuery?.readSession) return { skipped: true, reason: 'session-query-unavailable' };
    if (!this.curator?.callLlm) return { skipped: true, reason: 'llm-unavailable' };
    const route = this._currentRoute();
    if (!route?.provider || !route?.model) return { skipped: true, reason: 'no-route' };
    const due = this._dueCompensationTasks().slice(0, max);
    if (due.length === 0) return { skipped: true, reason: 'no-pending-task', pending: this._dueCompensationTasks().length };
    const summary = { attempted: 0, ok: 0, empty: 0, failed: 0, retried: 0, dropped: 0, errors: [] };
    for (const dueTask of due) {
      const task = { ...dueTask, key: dueTask.key ?? this._taskKey(dueTask.sessionId, dueTask.fromTurn, dueTask.toTurn) };
      // v2.2：来源复核（会话不存在 / 不再是根会话 → 不再处理，也不重新写入）。
      const source = await this._sourceStillAllowed(task.sessionId);
      if (!source.allowed) {
        task.llmStatus = 'dropped-source';
        task.lastError = { code: 'SOURCE_NOT_ALLOWED', message: source.reason, at: this._stamp(), route: this._routeKey() };
        task.updatedAt = this._stamp();
        task.nextRetryAt = null;
        summary.dropped += 1;
        this._saveTask(task);
        await this._noteDiagnostic({ kind: 'warn', code: 'COMPENSATION_DROPPED_SOURCE', message: `${task.key}: ${source.reason}` });
        await this._writeState({ tasks: this.state.tasks, taskOverflow: this.state.taskOverflow });
        continue;
      }
      summary.attempted += 1;
      task.llmStatus = 'running';
      this._saveTask(task);
      await this._writeState({ tasks: this.state.tasks, taskOverflow: this.state.taskOverflow });
      try {
        const loaded = await this.sessionQuery.readSession(task.sessionId);
        if (!loaded?.events) throw Object.assign(new Error('会话不可读'), { code: 'SESSION_UNAVAILABLE' });
        const allTurns = extractDeepTurns(loaded.events);
        const turns = allTurns.filter((turn) => turn.turn >= task.fromTurn && turn.turn <= task.toTurn);
        if (turns.length === 0) throw Object.assign(new Error('切片回合已不存在'), { code: 'SLICE_MISSING' });
        const [active, summaryText, memoirItems] = await Promise.all([
          this.store.listActive(),
          this.store.readSummary(),
          this.memoir ? this.memoir.list() : Promise.resolve([]),
        ]);
        const llm = await this._extractWithLlm({ sessionId: task.sessionId, turns, summary: summaryText, active, memoirItems });
        if (!llm.parsed) throw Object.assign(new Error(String(llm.failure?.message ?? '模型失败')), { code: llm.failure?.code ?? 'LLM_FAILED' });
        const knownIds = new Set(active.map((entry) => entry.id));
        const forgottenRecords = this.store.longTermForgotten?.() ?? [];
        // v2.2：先补坐标再校验，让"重新表达放行 / 同源重写拦截"有依据。
        this._attachSliceEvidence(llm.parsed, task.sessionId, turns);
        const { ops, errors } = validateDeepOps(llm.parsed, {
          knownIds,
          forgottenTexts: forgottenRecords.map((item) => item.text ?? '').filter(Boolean),
          forgottenRecords,
          forgetSimilarityThreshold: Number(this.config.forgetSimilarityThreshold ?? 0.55),
          maxOps: Number(this.config.deepMaxOpsPerCall ?? 16),
          maxContentBytes: Number(this.config.deepMaxContentBytes ?? 12000),
        });
        const applied = await this.applyOps(ops, { reason: 'deep-compensate', analysisEngine: 'llm' });
        const empty = (ops.memories ?? []).length === 0 && (ops.memoir ?? []).length === 0;
        task.llmStatus = 'ok';
        task.attempts = Number(task.attempts ?? 0);
        task.emptyResult = empty;
        task.lastSuccessAt = this._stamp();
        task.nextRetryAt = null;
        task.lastError = null;
        task.entryIds = [...new Set([...(task.entryIds ?? []), ...(applied.ids ?? [])])];
        task.memoirCount = Number(task.memoirCount ?? 0) + Number(applied.memoir ?? 0);
        task.updatedAt = this._stamp();
        if (empty) summary.empty += 1; else summary.ok += 1;
        if (errors.length > 0) summary.errors.push(...errors.slice(0, 2));
        await this._noteDiagnostic({ kind: 'success', code: 'COMPENSATION_OK', route: this._routeKey() });
      } catch (error) {
        task.attempts = Number(task.attempts ?? 0) + 1;
        const paused = task.attempts >= MAX_COMPENSATION_ATTEMPTS;
        task.llmStatus = paused ? 'paused' : 'retryable';
        task.nextRetryAt = paused ? null : new Date(Date.now() + this._backoffFor(task.attempts)).toISOString();
        task.lastError = {
          code: String(error?.code ?? 'COMPENSATION_FAILED'),
          message: String(error?.message ?? error).slice(0, 300),
          at: this._stamp(),
          route: this._routeKey(),
        };
        task.updatedAt = this._stamp();
        summary.failed += 1;
        if (task.llmStatus === 'retryable') summary.retried += 1;
        summary.errors.push(`${task.key}: ${task.lastError.code}`);
        await this._noteDiagnostic({ kind: 'error', code: task.lastError.code, message: task.lastError.message, route: this._routeKey() });
      }
      this._saveTask(task);
      await this._writeState({ tasks: this.state.tasks, taskOverflow: this.state.taskOverflow });
    }
    return { ok: true, ...summary };
  }

  /** 任务队列统计（供状态接口/报告使用）。 */
  taskSummary() {
    const all = this._allTasks().map(([key, task]) => ({ ...task, key: task?.key ?? key }));
    const counts = {};
    for (const task of all) counts[task.llmStatus] = (counts[task.llmStatus] ?? 0) + 1;
    const retryable = all.filter((task) => ['pending', 'retryable'].includes(task.llmStatus));
    const unfinished = all.filter((task) => ['pending', 'retryable', 'running', 'paused'].includes(task.llmStatus));
    return {
      total: all.length,
      queued: Object.keys(this.state.tasks ?? {}).length,
      overflow: (this.state.taskOverflow ?? []).length,
      unfinished: unfinished.length,
      counts,
      retryable: retryable.length,
      paused: all.filter((task) => task.llmStatus === 'paused').length,
      legacy: all.filter((task) => task.legacy === true).length,
      dropped: all.filter((task) => String(task.llmStatus ?? '').startsWith('dropped')).length,
      lastTidy: this.state.taskStats?.lastTidy ?? null,
      nextRetryAt: retryable.map((task) => task.nextRetryAt).filter(Boolean).sort()[0] ?? null,
    };
  }

  /* --------------------- 诊断状态（v2.1.2 / v2.2 增加 warn） --------------------- */

  async _noteDiagnostic({ kind, code, message = '', route = null }) {
    const at = this._stamp();
    const diagnostics = this.state.diagnostics ?? { currentError: null, lastSuccessAt: null, lastSuccessRoute: null, history: [] };
    if (kind === 'success') {
      diagnostics.lastSuccessAt = at;
      diagnostics.lastSuccessRoute = route;
      diagnostics.currentError = null;
    } else {
      const entry = { code: String(code ?? 'ERROR'), message: String(message ?? '').slice(0, 400), at, route };
      // warn 不覆盖 currentError（避免"队列整理"把真实错误顶掉），但仍进入历史。
      if (kind !== 'warn') diagnostics.currentError = entry;
      diagnostics.history = [...(diagnostics.history ?? []), entry].slice(-20);
      if (kind === 'warn') diagnostics.lastWarning = entry;
    }
    this.state.diagnostics = diagnostics;
    await this._writeState({ diagnostics, lastError: diagnostics.currentError?.message ?? '' }).catch(() => {});
  }

  /**
   * 调用一次（最多三次升档）模型做深度提取。
   * 返回 { parsed } 或 { failure: {code, message, route, timeoutMs} }；
   * 绝不把"没有产出可解析 JSON"当成成功。
   */
  async _extractWithLlm({ sessionId, turns, summary, active, memoirItems }) {
    if (!this.curator || typeof this.curator.callLlm !== 'function') {
      return { parsed: null, failure: { code: 'NO_LLM_SERVICE', message: 'llm service unavailable' } };
    }
    const input = buildExtractInput({
      sessionId,
      turns,
      summary,
      entries: active.slice(-60),
      memoir: memoirItems.slice(-30),
      budgetBytes: Number(this.config.deepMaxBytes ?? 48000),
      budgetTokens: Number(this.config.deepMaxTokens ?? 12000),
    });
    const maxTokens = Number(this.config.deepMaxOutputTokens ?? 4000);
    const cap = Math.max(maxTokens, Number(this.config.deepMaxOutputTokensCap ?? 12000));
    const effort = this._effortForRoute();
    const timeoutMs = Number(this.config.deepTimeoutMs ?? 180000);
    let tokens = maxTokens;
    let lastEmpty = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let response;
      try {
        response = await this.curator.callLlm(DEEP_SYSTEM_PROMPT, input, tokens, 'memory-deep-extract', {
          ...(effort ? { reasoningEffort: effort } : {}),
          // v2.1 修复：深度任务用自己的超时，而不是沿用 curatorTimeoutMs。
          timeoutMs,
        });
      } catch (error) {
        await this._noteEffortSupport(error);
        return {
          parsed: null,
          failure: {
            code: error?.code ?? 'LLM_ERROR',
            message: String(error?.message ?? error),
            route: error?.route ?? null,
            timeoutMs: error?.timeoutMs ?? timeoutMs,
          },
        };
      }
      if (response?.skipped) return { parsed: null, failure: { code: 'LLM_SKIPPED', message: String(response.reason ?? 'skipped') } };
      const text = String(response?.text ?? '');
      const parsed = extractDeepJson(text);
      if (parsed) return { parsed, failure: null };
      lastEmpty = text;
      // 推理模型可能把 max_tokens 全用在 reasoning 上，正文为空但 finish 不是 max-tokens：
      // 这种情况也按"截断"处理并升档预算，而不是当成解析失败。
      const reasoningOnly = !text.trim() && Number(response?.reasoningChars ?? 0) > 0;
      if ((response?.truncated === true || reasoningOnly) && tokens < cap) { tokens = Math.min(cap, tokens * 2); continue; }
      return {
        parsed: null,
        failure: {
          code: response?.truncated === true || reasoningOnly ? 'JSON_TRUNCATED' : 'JSON_PARSE_FAILED',
          message: `model returned ${text.length} chars without parseable JSON (finish=${response?.finishKind ?? 'unknown'}, reasoningChars=${response?.reasoningChars ?? 0})`,
          route: response?.route ?? null,
          timeoutMs,
        },
      };
    }
    return {
      parsed: null,
      failure: { code: 'JSON_PARSE_FAILED', message: `no parseable JSON after retries (last ${String(lastEmpty ?? '').length} chars)`, timeoutMs },
    };
  }

  /**
   * 落库：新增/更新记忆、建立关联、写入共同回忆、标记失效。
   * 所有写入都是幂等的：重复执行不会产生重复条目。
   */
  async applyOps(ops = {}, options = {}) {
    const result = { added: 0, updated: 0, memoir: 0, links: 0, memoirLinks: 0, invalidated: 0, errors: [], ids: [] };
    const reason = String(options.reason ?? 'deep');
    // analysisEngine 决定落库标记：只有真正的大模型分析才标 deep-add / deep-update，
    // 规则降级必须带 -rule 后缀，避免以后误判"已做过模型分析"。
    const analysisEngine = String(options.analysisEngine ?? 'llm');
    const isLlm = analysisEngine === 'llm';
    const addOp = isLlm ? 'deep-add' : 'deep-add-rule';
    const updateOp = isLlm ? 'deep-update' : 'deep-update-rule';
    for (const op of ops.memories ?? []) {
      try {
        if (op.op === 'update' && op.targetId) {
          // 模型失败降级时不做 update，避免用规则结果覆盖已有高质量记忆。
          if (!isLlm) { result.errors.push(`规则降级不执行更新 ${op.targetId}`); continue; }
          const patch = {
            content: op.content,
            summary: op.summary,
            tags: op.tags,
            importance: op.importance,
            affect: op.affect,
            category: op.category,
            evidenceType: op.evidenceType,
            inferenceBasis: op.inferenceBasis,
            confidence: op.confidence,
            quote: op.quote,
            related: op.related,
            sourceType: 'deep',
            curatorOp: updateOp,
          };
          const updated = await this.store.update(op.targetId, patch, reason);
          if (updated?.changed) {
            result.updated += 1;
            result.ids.push(op.targetId);
            await this.store.journal?.({ op: 'deep-update', id: op.targetId, fields: updated.fields ?? [], reason });
          }
          continue;
        }
        const entry = await this.store.add({
          content: op.content,
          summary: op.summary,
          tags: op.tags,
          importance: op.importance,
          affect: op.affect,
          category: op.category,
          evidenceType: op.evidenceType,
          inferenceBasis: op.inferenceBasis,
          confidence: op.confidence,
          quote: op.quote,
          related: op.related,
          supersedes: op.supersedes,
          evidence: op.evidence,
          observedAt: op.observedAt,
          sourceType: 'deep',
          curatorOp: addOp,
          dedupe: true,
          context: `deep:${reason}`,
        });
        result.added += 1;
        result.ids.push(entry.id);
      } catch (error) {
        if (error?.code === 'DUPLICATE_MEMORY') { result.errors.push(`重复记忆已跳过：${error.memoryId ?? ''}`); continue; }
        result.errors.push(String(error?.message ?? error));
      }
    }
    for (const link of ops.links ?? []) {
      try {
        await this.store.link(link.from, link.to);
        result.links += 1;
      } catch (error) {
        result.errors.push(`关联失败 ${link.from}→${link.to}：${String(error?.message ?? error)}`);
      }
    }
    for (const item of ops.invalidate ?? []) {
      try {
        await this.store.invalidate(item.id, item.reason || '深度整合判定失效');
        result.invalidated += 1;
      } catch (error) {
        result.errors.push(`标记失效失败 ${item.id}：${String(error?.message ?? error)}`);
      }
    }
    if (this.memoir && Array.isArray(ops.memoir)) {
      for (const item of ops.memoir) {
        try {
          const added = await this.memoir.add({
            title: item.title,
            at: item.at,
            background: item.background,
            course: item.course,
            followup: item.followup,
            quote: item.quote,
            affect: item.affect,
            related: item.related ?? [],
            category: 'relation.memory',
          });
          if (added.created) result.memoir += 1;
        } catch (error) {
          result.errors.push(`共同回忆写入失败：${String(error?.message ?? error)}`);
        }
      }
    }
    // 关联双向补齐：新条目 related 里指向的旧条目也要反向记住它。
    for (const id of result.ids) {
      const entry = await this.store.get(id).catch(() => null);
      for (const other of entry?.related ?? []) {
        if (!result.ids.includes(other)) {
          try { await this.store.link(id, other); } catch { /* 关联失败不阻塞主流程 */ }
        }
      }
    }
    // 共同回忆与结构化记忆相互关联：模型没给 related 时，用正文重合度补上证据链。
    let memoirLinked = 0;
    if (this.memoir && Array.isArray(ops.memoir) && ops.memoir.length > 0) {
      const enriched = await this.enrichMemoirLinks().catch((error) => {
        this.logger?.warn?.(`[dsh-memory-feiyu] 回忆录关联补全失败: ${String(error?.message ?? error)}`);
        return null;
      });
      memoirLinked = Number(enriched?.linked ?? 0);
    }
    const totals = { ...this.state.totals };
    totals.memories += result.added;
    totals.updated += result.updated;
    totals.memoir += result.memoir;
    totals.links += result.links;
    // v2.1 修复：回忆录关联数单独统计，避免"回忆录有 36 条但 links 恒为 0"。
    totals.memoirLinks = Number(totals.memoirLinks ?? 0) + memoirLinked;
    totals.invalidated += result.invalidated;
    result.memoirLinks = memoirLinked;
    await this._writeState({ totals });
    return result;
  }

  /* --------------------- 周期整合（2.4.2：每 batchSize 条真实新增处理一批） --------------------- */

  /** 解析 journal 文本中的新增事件（store.add 成功提交时写入，含 sourceType）；返回新增事件与已完整消费到的字节位置。 */
  _parseJournalAdds(input, startOffset = 0) {
    // 直接处理原始字节：尾部截断在多字节 UTF-8 字符中间时，不能先解码再重编码（会变成 U+FFFD 并使偏移错位）。
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
    const from = Math.max(0, Math.min(buffer.length, Number(startOffset) || 0));
    const out = [];
    let consumed = from;
    let cursor = from;
    while (cursor < buffer.length) {
      const newline = buffer.indexOf(10, cursor);
      const end = newline === -1 ? buffer.length : newline;
      const line = buffer.subarray(cursor, end).toString('utf8');
      const collectAdd = () => {
        if (!line || !line.includes('"op":"add"')) return;
        let record;
        try { record = JSON.parse(line); } catch { return; }
        if (record?.op === 'add' && /^mem-[0-9a-f]{8}$/.test(String(record.id ?? ''))) {
          // 历史重建导入（rebuild-history，sourceType=history-rebuild）不是“新增”，不计入批次。
          if (String(record.sourceType ?? '') !== 'history-rebuild') {
            out.push({ ts: String(record.ts ?? ''), id: String(record.id), sourceType: String(record.sourceType ?? '') });
          }
        }
      };
      if (newline === -1) {
        // 文件尾部没有换行：能完整解析成 JSON 才是已结束的完整记录；否则视为尚未写完，留待下次读取。
        let complete = false;
        try { JSON.parse(line); complete = true; } catch { /* 不完整尾行 */ }
        if (!complete) break;
        collectAdd();
        consumed = end;
        break;
      }
      // 已带换行的行无论解析成功与否都已经结束：损坏记录跳过，但字节偏移可以推进。
      collectAdd();
      cursor = newline + 1;
      consumed = cursor;
    }
    return { adds: out, consumed };
  }

  /** 读取 journal.jsonl 全部新增事件（只包含已完整写入的记录）。 */
  async _readJournalAdds() {
    let buffer = Buffer.alloc(0);
    try {
      buffer = await fs.readFile(this.store.journalFile);
    } catch {
      return [];
    }
    return this._parseJournalAdds(buffer, 0).adds;
  }

  /**
   * 把 journal 新增事件同步到待处理队列（按 journal 写入顺序），维护 addCursor。
   * - 新增口径 = store.add 成功提交（journal op=add）。更新/关联/归档/恢复/回滚/重建导入/整合自身输出都不会产生 add 事件；
   * - 用 journal 字节偏移（addCursor.offset）作为主游标：journal 只追加，因此同毫秒多条、时钟回拨/乱序时间戳都不会漏计或重计；
   * - 另维护 addSeenIds（有界）用于 journal 被截断/重建后回退为全量扫描时去重；
   * - 首次启用（无 addCursor）：以当前 journal 末尾为基线，不回放历史；
   * - 队列有安全上限，超出时淘汰最早的并写 journal 记录 ID（不静默丢失）。
   * @returns {Promise<number>} 当前待处理数量
   */
  async _syncAddQueue() {
    const c = this.state.consolidation ?? (this.state.consolidation = {});
    if (!Array.isArray(c.queue)) c.queue = [];
    if (!Array.isArray(c.deferred)) c.deferred = [];
    if (!Array.isArray(c.batches)) c.batches = [];
    if (!Array.isArray(c.addSeenIds)) c.addSeenIds = [];
    if (!c.batchesToday || typeof c.batchesToday !== 'object') c.batchesToday = { day: '', count: 0 };
    if (!c.batchesToday.day) c.batchesToday = { day: this._stamp().slice(0, 10), count: Number(c.batchesToday.count ?? 0) };
    const cursor = c.addCursor && typeof c.addCursor === 'object' ? c.addCursor : null;
    let size = 0;
    let stamp = '';
    try {
      const stat = await fs.stat(this.store.journalFile);
      size = stat.size;
      stamp = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch { size = 0; stamp = ''; }
    if (cursor && c.addCursorJournalStamp === stamp) return c.queue.length;
    let buffer = Buffer.alloc(0);
    try { buffer = await fs.readFile(this.store.journalFile); } catch { /* 缺失的 journal 按空文件处理 */ }
    if (!cursor) {
      // 基线：记住当前 journal 末尾的新增事件时间戳与 ID，把偏移定位到已完整消费的末尾，不回放历史，也不越过未写完的尾行。
      const { adds, consumed } = this._parseJournalAdds(buffer, 0);
      const last = adds.at(-1) ?? null;
      const maxTs = adds.reduce((max, item) => (item.ts > max ? item.ts : max), '');
      c.addCursor = {
        ts: maxTs || (last?.ts ?? ''),
        ids: adds.filter((item) => item.ts === (maxTs || last?.ts)).map((item) => item.id).slice(-2000),
        offset: consumed,
      };
      c.addSeenIds = adds.map((item) => item.id).slice(-5000);
      c.addCursorJournalStamp = stamp;
      c.baselineReason = 'batch-cursor';
      c.baselineAt = c.baselineAt ?? this._stamp();
      await this._writeState({ consolidation: c });
      try { await this.store.journal({ op: 'deep-consolidation-baseline', mode: 'batch-cursor', baselineAt: c.baselineAt, pending: 0 }); } catch { /* ignore */ }
      return c.queue.length;
    }
    let start = Number(cursor.offset);
    if (!Number.isFinite(start) || start < 0 || start > buffer.length) start = 0; // journal 被截断/重建：回退全量扫描并用 addSeenIds 去重
    const { adds, consumed } = this._parseJournalAdds(buffer, start);
    const queued = new Set(c.queue);
    const deferred = new Set(c.deferred);
    const claimed = new Set((c.batches ?? []).flatMap((record) => record.ids ?? []));
    const seen = new Set(c.addSeenIds);
    for (const item of adds) {
      if (queued.has(item.id) || deferred.has(item.id) || claimed.has(item.id) || seen.has(item.id)) continue;
      c.queue.push(item.id);
      queued.add(item.id);
      c.addSeenIds.push(item.id);
      seen.add(item.id);
    }
    if (c.addSeenIds.length > 5000) c.addSeenIds = c.addSeenIds.slice(-5000);
    // ts/ids 仅作参考信息：记录已扫描到的最新时间戳（不用于判定先后）。
    let maxTs = String(cursor.ts ?? '');
    let ids = Array.isArray(cursor.ids) ? cursor.ids : [];
    for (const item of adds) {
      if (item.ts > maxTs) { maxTs = item.ts; ids = [item.id]; }
      else if (item.ts === maxTs && !ids.includes(item.id)) ids = [...ids, item.id].slice(-2000);
    }
    c.addCursor = { ts: maxTs, ids, offset: Math.max(start, consumed) };
    const totalQueued = c.queue.length + (c.batches ?? []).reduce((sum, record) => sum + (record.ids?.length ?? 0), 0);
    if (totalQueued > MAX_CONSOLIDATION_QUEUE) {
      const excess = totalQueued - MAX_CONSOLIDATION_QUEUE;
      const dropped = c.queue.slice(0, Math.min(excess, c.queue.length));
      c.queue = c.queue.slice(dropped.length);
      c.overflow = { at: this._stamp(), dropped: dropped.slice(0, 50), total: dropped.length, requested: excess, remaining: c.queue.length + (c.batches ?? []).reduce((sum, record) => sum + (record.ids?.length ?? 0), 0) };
      // 只淘汰未认领队列；已认领批次保留。溢出必须留下可见记录，不能静默丢失。
      try { await this.store.journal({ op: 'deep-consolidation-queue-overflow', dropped: dropped.slice(0, 50), total: dropped.length, remaining: c.overflow.remaining }); } catch { /* ignore */ }
      this.logger?.warn?.(`[dsh-memory-feiyu] Deep 整合待处理队列达到上限，已淘汰最早的未认领 ID ${dropped.length} 条（journal 已记录）`);
    }
    c.addCursorJournalStamp = stamp;
    await this._writeState({ consolidation: c });
    return c.queue.length;
  }

  _batchSize() {
    return Math.max(1, Number(this.config.deepConsolidationBatchSize ?? 15));
  }

  _batchesToday(day) {
    const b = this.state.consolidation?.batchesToday;
    return b?.day === day ? Number(b.count ?? 0) : 0;
  }

  _pendingConsolidation(c = this.state.consolidation) {
    return (c?.queue?.length ?? 0) + (c?.batches ?? []).reduce((sum, record) => sum + (record?.ids?.length ?? 0), 0);
  }

  _deferredBatchIds(c = this.state.consolidation) {
    return (c?.batches ?? []).filter((record) => record.deferred === true).flatMap((record) => record.ids ?? []);
  }

  _pickAutoRecord(c, now = this.now().getTime()) {
    return (c.batches ?? [])
      .filter((record) => record.autoEligible === true && record.deferred !== true)
      .filter((record) => record.phase === 'apply' || record.autoRequests < 2)
      .filter((record) => !record.nextRetryAt || (Date.parse(record.nextRetryAt) || 0) <= now)
      .sort((a, b) => String(a.nextRetryAt ?? a.createdAt ?? '').localeCompare(String(b.nextRetryAt ?? b.createdAt ?? '')) || String(a.key).localeCompare(String(b.key)))[0] ?? null;
  }

  _pickManualRecord(c) {
    return [...(c.batches ?? [])]
      .sort((a, b) => Number(b.deferred === true) - Number(a.deferred === true)
        || Number(b.phase === 'apply') - Number(a.phase === 'apply')
        || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
        || String(a.key).localeCompare(String(b.key)))[0] ?? null;
  }

  async _persistBatch(c, key, patch = {}, consolidationExtra = {}, statePatch = {}) {
    const next = structuredClone(c);
    const index = next.batches.findIndex((record) => record.key === key);
    if (index < 0) return { ok: false, error: new Error(`批次记录不存在：${key}`) };
    next.batches[index] = { ...next.batches[index], ...patch, updatedAt: this._stamp() };
    Object.assign(next, consolidationExtra);
    const committed = await this._commitConsolidation(next, statePatch);
    if (!committed.ok) return { ok: false, error: committed.error };
    return { ok: true, c: next, record: next.batches[index] };
  }

  async _removeBatchRecord(c, key, consolidationExtra = {}, statePatch = {}) {
    const next = structuredClone(c);
    next.batches = (next.batches ?? []).filter((record) => record.key !== key);
    Object.assign(next, consolidationExtra);
    const committed = await this._commitConsolidation(next, statePatch);
    if (!committed.ok) return { ok: false, error: committed.error };
    return { ok: true, c: next };
  }

  async _claimBatchRecord(c, ids, automatic, reason) {
    const next = structuredClone(c);
    const take = new Set(ids);
    next.queue = (next.queue ?? []).filter((id) => !take.has(id));
    next.batches = Array.isArray(next.batches) ? next.batches : [];
    const base = `batch-${sha256(ids.join(',')).slice(0, 16)}`;
    let key = base;
    let suffix = 1;
    while (next.batches.some((record) => record.key === key)) key = `${base}-${++suffix}`;
    const now = this._stamp();
    const day = now.slice(0, 10);
    const record = {
      key,
      ids: [...ids],
      phase: 'model',
      plan: null,
      planInput: null,
      autoRequests: 0,
      manualRequests: 0,
      autoEligible: automatic === true,
      deferred: false,
      origin: automatic ? 'auto' : 'manual',
      quotaCharged: automatic === true,
      nextRetryAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    next.batches.push(record);
    next.lastBatchStart = { at: now, reason, size: ids.length, deferred: false, key };
    if (automatic) next.batchesToday = { day, count: this._batchesToday(day) + 1 };
    const committed = await this._commitConsolidation(next);
    if (!committed.ok) return { ok: false, error: committed.error };
    return { ok: true, c: next, record: next.batches.find((item) => item.key === key) };
  }

  _formatWriteError(item) {
    const message = String(item?.message ?? item);
    return item?.op === 'supersede'
      ? `替代失败 ${item.oldId}→${item.newId}：${message}`
      : `关联失败 ${item?.from}→${item?.to}：${message}`;
  }

  _failInfo(error, extra = {}) {
    return {
      code: String(error?.code ?? extra.code ?? 'CONSOLIDATION_FAILED'),
      message: String(error?.message ?? error ?? extra.message ?? '').slice(0, 300),
      at: this._stamp(),
      route: this._routeKey(),
    };
  }

  async _failBatchRecord(c, record, error, meta = {}) {
    const info = this._failInfo(error);
    const exhausted = record.autoEligible === true && Number(record.autoRequests ?? 0) >= 2;
    const deferred = record.deferred === true || exhausted || record.autoEligible !== true;
    const nowMs = this.now().getTime();
    const backoffMs = meta.noRoute ? 5 * 60_000 : Math.min(6 * 3_600_000, 60_000 * 2 ** Math.min(Number(meta.attempts ?? 1) - 1, 6));
    const nextRetryAt = deferred ? null : new Date(nowMs + backoffMs).toISOString();
    const failed = { ...record, lastError: info, deferred, nextRetryAt };
    const lastBatch = {
      kind: 'batch',
      at: this._stamp(),
      reason: meta.reason ?? '',
      ids: (meta.ids ?? record.ids).slice(0, 20),
      size: (meta.ids ?? record.ids).length,
      skipped: meta.skipped ?? 0,
      requests: meta.requests ?? 0,
      attempts: meta.attempts ?? 0,
      durationMs: meta.durationMs ?? 0,
      finish: meta.finish ?? 'error',
      links: 0, superseded: 0, duplicates: 0, suggestions: 0, noChanges: false,
      errors: [info.message.slice(0, 200)],
      failed: true,
      code: info.code,
      remaining: record.ids.length,
      autoRequests: record.autoRequests,
      deferred,
    };
    const consolidationExtra = {
      lastBatch,
      lastBatchStart: { ...(c.lastBatchStart ?? {}), at: lastBatch.at, reason: meta.reason ?? c.lastBatchStart?.reason ?? '' },
      failure: { ...info, count: Number(c.failure?.count ?? 0) + 1 },
    };
    const statePatch = {
      runs: [...(this.state.runs ?? []), lastBatch].slice(-50),
      lastError: info.message,
    };
    const persisted = await this._persistBatch(c, record.key, {
      lastError: info,
      deferred,
      nextRetryAt,
      updatedAt: this._stamp(),
    }, consolidationExtra, statePatch);
    if (deferred && record.deferred !== true) {
      try { await this.store.journal({ op: 'deep-consolidation-deferred', ids: record.ids.slice(0, 20), count: record.ids.length, code: info.code }); } catch { /* ignore */ }
    }
    await this._noteDiagnostic({ kind: 'error', code: info.code, message: info.message, route: info.route }).catch?.(() => {});
    this.logger?.warn?.(`[dsh-memory-feiyu] 深度整合批次失败：${info.message}`);
    return { ok: persisted.ok, info, deferred, nextRetryAt, failed };
  }

  async dueConsolidation() {
    if (this.config.deepEnabled === false || this.config.deepConsolidationEnabled === false) {
      return { due: false, reason: 'disabled' };
    }
    const pending = await this._syncAddQueue();
    const c = this.state.consolidation;
    const batchSize = this._batchSize();
    const totalPending = this._pendingConsolidation(c);
    const record = this._pickAutoRecord(c, this.now().getTime());
    if (record) {
      return {
        due: true,
        reason: record.phase === 'apply' ? 'local-retry' : 'batch-record',
        recordKey: record.key,
        pending: totalPending,
        batchSize,
        autoRequests: record.autoRequests,
      };
    }
    const day = this._stamp().slice(0, 10);
    const batchesToday = this._batchesToday(day);
    if (batchesToday >= Number(this.config.deepConsolidationRunsPerDay ?? 2)) {
      return { due: false, reason: 'daily-limit', batchesToday, pending: totalPending, batchSize };
    }
    if ((c.queue?.length ?? 0) < batchSize) {
      return { due: false, reason: 'below-threshold', pending: totalPending, batchSize, batchesToday };
    }
    return { due: true, reason: 'batch', pending: totalPending, batchSize, batchesToday };
  }

  /**
   * 处理一个原始批次（自动或手动）。批次身份在认领时冻结；每个原始批次自动底层请求最多两次。
   * 手动重试每次最多两次请求，单独计数，不刷新自动预算。
   */
  async runConsolidation(reason = 'manual') {
    if (this._running) return { skipped: true, reason: 'already-running' };
    this._running = this._runConsolidationBatch(reason, reason !== 'manual' && reason !== 'tool').finally(() => { this._running = null; });
    return this._running;
  }

  async _runConsolidationBatch(reason, automatic) {
    const startedMs = this.now().getTime();
    const lock = await this._lock();
    if (!lock) return { skipped: true, reason: 'locked' };
    let recordKey = '';
    try {
      let c = this.state.consolidation;
      if (automatic) {
        const due = await this.dueConsolidation();
        if (!due.due) return { skipped: true, reason: due.reason, ...due };
        c = this.state.consolidation;
      }
      await this._syncAddQueue();
      c = this.state.consolidation;
      let record = automatic ? this._pickAutoRecord(c, this.now().getTime()) : this._pickManualRecord(c);
      if (!record) {
        const ready = automatic ? (c.queue?.length ?? 0) >= this._batchSize() : (c.queue?.length ?? 0) > 0;
        if (!ready) return { skipped: true, reason: 'nothing-pending', pending: this._pendingConsolidation(c) };
        if (!this.curator?.callLlm) return { skipped: true, reason: 'llm-unavailable' };
        const ids = (c.queue ?? []).slice(0, this._batchSize());
        const claimed = await this._claimBatchRecord(c, ids, automatic, reason);
        if (!claimed.ok) return { ok: false, code: 'STATE_WRITE_FAILED', error: `批次认领状态写入失败：${String(claimed.error?.message ?? claimed.error)}` };
        c = claimed.c;
        record = claimed.record;
      }
      recordKey = record.key;
      if (!record.plan && !this.curator?.callLlm) return { skipped: true, reason: 'llm-unavailable' };

      let requests = 0;
      let attempts = 0;
      let finish = 'unknown';
      let input = null;
      let plan = null;
      let lastError = null;
      let skippedIds = [];
      let skipped = 0;

      if (!(record.phase === 'apply' && record.plan)) {
        const all = await this.store.listAll(true, true);
        const byId = new Map(all.map((entry) => [entry.id, entry]));
        for (const id of record.ids) {
          const entry = byId.get(id);
          if (!entry || entry.status === 'deleted') skippedIds.push(id);
        }
        skipped = skippedIds.length;
        const batch = record.ids.map((id) => byId.get(id)).filter((entry) => entry && entry.status !== 'deleted');
        if (batch.length === 0) {
          const run = {
            kind: 'batch', at: this._stamp(), reason, ids: record.ids.slice(0, 20), size: record.ids.length, skipped,
            requests: 0, attempts: 0, durationMs: this.now().getTime() - startedMs, finish: 'noop',
            links: 0, superseded: 0, duplicates: 0, suggestions: 0, noChanges: false, remaining: 0,
            errors: [], autoRequests: record.autoRequests, deferred: false,
          };
          const removed = await this._removeBatchRecord(c, record.key, {
            lastBatch: run,
            lastRunAt: run.at,
            lastEntryCount: (await this.store.listActive().catch(() => [])).length,
          }, {
            runs: [...(this.state.runs ?? []), run].slice(-50),
          });
          if (!removed.ok) return { ok: false, code: 'STATE_WRITE_FAILED', error: `完成状态写入失败：${String(removed.error?.message ?? removed.error)}` };
          try { await this.store.journal({ op: 'deep-consolidate', ...run }); } catch { /* ignore */ }
          return { ok: true, noop: true, run };
        }

        const candidates = await this._collectCandidates(batch, byId);
        input = buildConsolidateBatchInput({
          batch,
          candidates,
          maxBytes: Number(this.config.deepConsolidationInputMaxBytes ?? 24000),
          maxTokens: Number(this.config.deepMaxTokens ?? 12000),
        });
        if (input.includedBatchIds.length === 0) {
          const error = Object.assign(new Error('输入预算不足以容纳任何一条本批新增记忆；保留批次等待配置调整'), { code: 'INPUT_TOO_SMALL' });
          const failed = await this._failBatchRecord(c, record, error, { reason, requests: 0, attempts: 0, durationMs: this.now().getTime() - startedMs, finish: 'input-too-small', ids: record.ids, skipped });
          return { ok: false, code: 'INPUT_TOO_SMALL', error: error.message, requests: 0, nextRetryAt: failed.nextRetryAt };
        }

        const maxTokens = Math.min(Number(this.config.deepMaxOutputTokens ?? 4000), 4000);
        const timeoutMs = Number(this.config.deepTimeoutMs ?? 180000);
        let manualUsed = 0;
        const budget = automatic ? Math.max(0, 2 - Number(record.autoRequests ?? 0)) : 2;
        if (budget <= 0) return { ok: false, code: 'BUDGET_EXHAUSTED', requests: 0, nextRetryAt: record.nextRetryAt };
        for (let attempt = 0; attempt < budget && !plan; attempt += 1) {
          if (automatic && Number(record.autoRequests ?? 0) >= 2) break;
          if (!automatic && manualUsed >= 2) break;
          const beforeAuto = Number(record.autoRequests ?? 0);
          const beforeManual = Number(record.manualRequests ?? 0);
          const reserved = await this._persistBatch(c, record.key, automatic
            ? { autoRequests: beforeAuto + 1 }
            : { manualRequests: beforeManual + 1 });
          if (!reserved.ok) return { ok: false, code: 'STATE_WRITE_FAILED', error: `请求预算持久化失败，未发出模型请求：${String(reserved.error?.message ?? reserved.error)}`, requests };
          c = reserved.c;
          record = reserved.record;
          attempts += 1;

          let response = null;
          let callError = null;
          try {
            const effort = this._effortForRoute();
            response = await this.curator.callLlm(DEEP_CONSOLIDATE_BATCH_SYSTEM_PROMPT, input.text, maxTokens, 'memory-deep-consolidate', {
              ...(effort ? { reasoningEffort: effort } : {}),
              timeoutMs,
              singleAttempt: true,
              maxRequests: 1,
            });
          } catch (error) {
            callError = error;
          }
          let actual = 1;
          if (callError) actual = Number.isFinite(Number(callError.requests)) ? Number(callError.requests) : 1;
          else if (response?.requests != null && Number.isFinite(Number(response.requests))) actual = Number(response.requests);
          else if (response?.skipped) actual = 0;
          requests += actual;
          if (!automatic) manualUsed += actual;
          const adjusted = await this._persistBatch(c, record.key, automatic
            ? { autoRequests: beforeAuto + actual }
            : { manualRequests: beforeManual + actual });
          if (!adjusted.ok) return { ok: false, code: 'STATE_WRITE_FAILED', error: `请求计数持久化失败：${String(adjusted.error?.message ?? adjusted.error)}`, requests };
          c = adjusted.c;
          record = adjusted.record;

          if (callError) {
            lastError = callError;
            finish = String(callError.code ?? 'error');
            await this._noteEffortSupport(callError);
            continue;
          }
          if (response?.skipped) {
            lastError = Object.assign(new Error(String(response.reason ?? 'llm-skipped')), { code: 'NO_ROUTE' });
            finish = 'skipped';
            break;
          }
          finish = String(response?.finishKind ?? 'unknown');
          if (response?.truncated || finish === 'max-tokens') {
            lastError = Object.assign(new Error('整合输出被截断'), { code: 'LLM_TRUNCATED' });
            continue;
          }
          const candidate = parseBatchResponse(response?.text);
          if (!candidate || typeof candidate !== 'object') {
            lastError = Object.assign(new Error(`整合输出无法解析为 JSON（${String(response?.text ?? '').length} chars）`), { code: 'JSON_PARSE_FAILED' });
            continue;
          }
          const knownIds = new Set([...input.includedBatchIds, ...input.includedCandidateIds]);
          const entryTimes = new Map();
          for (const id of knownIds) {
            const entry = byId.get(id);
            entryTimes.set(id, entry ? Date.parse(String(entry.createdAt ?? '')) || 0 : 0);
          }
          const validated = validateConsolidationBatchPlan(candidate, knownIds, {
            maxOps: Number(this.config.deepMaxOpsPerCall ?? 16),
            batchIds: input.includedBatchIds,
            entryTimes,
          });
          if (!validated.valid) {
            lastError = Object.assign(new Error(`整合输出未通过结构校验：${validated.errors.join('；')}`), { code: 'INVALID_PLAN' });
            continue;
          }
          plan = validated;
        }
        if (!plan) {
          const error = lastError ?? Object.assign(new Error('整合输出为空'), { code: 'CONSOLIDATION_EMPTY' });
          const failed = await this._failBatchRecord(c, record, error, {
            reason, requests, attempts, durationMs: this.now().getTime() - startedMs, finish,
            ids: record.ids, skipped, noRoute: error.code === 'NO_ROUTE',
          });
          return { ok: false, error: String(error.message ?? error), code: String(error.code ?? 'CONSOLIDATION_FAILED'), requests, attempts, nextRetryAt: failed.nextRetryAt, deferred: failed.deferred };
        }
        const endpoints = new Set([
          ...plan.associations.flatMap(item => [item.from, item.to]),
          ...plan.corrections.flatMap(item => [item.oldId, item.newId]),
        ]);
        const planInput = {
          batchIds: [...input.includedBatchIds], candidateIds: [...input.includedCandidateIds],
          hashes: Object.fromEntries([...endpoints].map(id => [id, planSourceHash(byId.get(id))])),
        };
        const appliedPlan = await this._persistBatch(c, record.key, {
          phase: 'apply',
          plan,
          planInput,
          nextRetryAt: null,
          lastError: null,
        });
        if (!appliedPlan.ok) return { ok: false, code: 'STATE_WRITE_FAILED', error: `操作计划持久化失败，未执行写入：${String(appliedPlan.error?.message ?? appliedPlan.error)}`, requests };
        c = appliedPlan.c;
        record = appliedPlan.record;
      } else {
        plan = record.plan;
        input = {
          includedBatchIds: record.planInput?.batchIds ?? record.ids,
          includedCandidateIds: record.planInput?.candidateIds ?? [],
          candidates: record.planInput?.candidateIds?.length ?? 0,
          bytes: 0,
          text: '',
        };
        // 计划只覆盖 planInput.batchIds；其余 ID 是输入预算未容纳的剩余记录，不能当作已删除清掉。
        skippedIds = [];
        skipped = 0;
      }

      const applied = await this._applyConsolidationOps(plan, { reason, batchKey: record.key, hashes: record.planInput?.hashes ?? {} });
      c = this.state.consolidation;
      if (applied.writeErrors.length > 0) {
        const error = Object.assign(new Error(`本地写入失败：${applied.writeErrors.slice(0, 2).map((item) => this._formatWriteError(item)).join('；')}`), { code: 'LOCAL_WRITE_FAILED' });
        const nextRetryAt = new Date(this.now().getTime() + 60_000).toISOString();
        const failed = await this._persistBatch(c, record.key, {
          lastError: this._failInfo(error),
          nextRetryAt,
          phase: 'apply',
        }, {
          lastBatch: {
            kind: 'batch', at: this._stamp(), reason, ids: record.ids.slice(0, 20), size: record.ids.length,
            inputSize: (input.includedBatchIds ?? []).length,
            skipped, requests, attempts, durationMs: this.now().getTime() - startedMs, finish,
            links: applied.links, superseded: applied.superseded, repaired: applied.repaired, duplicates: plan.duplicates.length,
            suggestions: plan.suggestions.length + applied.conflicts, noChanges: plan.noChanges === true,
            errors: [...plan.suggestions.map((item) => item.oldId ? `替代跳过（${item.cause}）：${item.oldId}→${item.newId}` : `关联跳过（${item.cause}）：${item.from}→${item.to}`), ...applied.errors, ...applied.writeErrors.map((item) => this._formatWriteError(item))].slice(0, 20),
            failed: true, code: 'LOCAL_WRITE_FAILED', remaining: record.ids.length, autoRequests: record.autoRequests,
          },
        }, { lastError: error.message });
        const systemicWriteFailure = applied.writeErrors.some((item) => SYSTEMIC_WRITE_ERROR_CODES.has(String(item.code ?? '').toUpperCase()));
        const savedRecord = failed.ok ? failed.record : null;
        const planPersisted = Boolean(savedRecord?.phase === 'apply' && savedRecord?.plan);
        const safeToContinue = failed.ok === true && planPersisted && !systemicWriteFailure;
        return {
          ok: false, code: 'LOCAL_WRITE_FAILED', error: error.message, requests, attempts, nextRetryAt,
          planSaved: failed.ok, planPersisted, safeToContinue,
        };
      }

      const completed = new Set([...(input.includedBatchIds ?? []), ...skippedIds]);
      const remaining = record.ids.filter((id) => !completed.has(id));
      const autoExhausted = automatic && Number(record.autoRequests ?? 0) >= 2;
      const planNotes = plan.suggestions.map((item) => item.oldId
        ? `替代跳过（${item.cause}）：${item.oldId}→${item.newId}`
        : `关联跳过（${item.cause}）：${item.from}→${item.to}`);
      const run = {
        kind: 'batch',
        at: this._stamp(),
        reason,
        ids: record.ids.slice(0, 20),
        size: record.ids.length,
        inputSize: (input.includedBatchIds ?? []).length,
        skipped,
        requests,
        attempts,
        durationMs: this.now().getTime() - startedMs,
        finish,
        links: applied.links,
        superseded: applied.superseded,
        repaired: applied.repaired,
        duplicates: plan.duplicates.length,
        suggestions: plan.suggestions.length + applied.conflicts,
        skippedOps: applied.skippedOps,
        noChanges: plan.noChanges === true,
        candidates: input.candidates ?? 0,
        inputBytes: input.bytes ?? 0,
        errors: [...planNotes, ...applied.errors, ...applied.skipped.map((item) => item.reason)].slice(0, 20),
        remaining: remaining.length,
        autoRequests: record.autoRequests,
        manualRequests: record.manualRequests,
        deferred: false,
      };
      if (remaining.length === 0) {
        const removed = await this._removeBatchRecord(c, record.key, {
          lastBatch: run,
          lastRunAt: run.at,
          lastEntryCount: (await this.store.listActive().catch(() => [])).length,
        }, {
          runs: [...(this.state.runs ?? []), run].slice(-50),
          totals: {
            ...this.state.totals,
            runs: (this.state.totals?.runs ?? 0) + 1,
            consolidated: (this.state.totals?.consolidated ?? 0) + 1,
          },
          lastError: '',
        });
        if (!removed.ok) return { ok: false, code: 'STATE_WRITE_FAILED', error: `完成状态写入失败：${String(removed.error?.message ?? removed.error)}`, requests };
        await this._noteDiagnostic({ kind: 'success', code: 'CONSOLIDATION_OK', route: this._routeKey() }).catch?.(() => {});
        try { await this.store.journal({ op: 'deep-consolidate', ...run, errors: run.errors.slice(0, 3) }); } catch { /* ignore */ }
        this.lastRunResult = run;
        return { ok: true, run, plan: { duplicates: plan.duplicates.length, associations: plan.associations.length, corrections: plan.corrections.length, noChanges: plan.noChanges } };
      }
      const deferred = record.autoEligible !== true || autoExhausted;
      run.deferred = deferred;
      const partial = await this._persistBatch(c, record.key, {
        ids: remaining,
        phase: 'model',
        plan: null,
        planInput: null,
        deferred,
        nextRetryAt: null,
        lastError: null,
      }, {
        lastBatch: run,
        lastRunAt: run.at,
      }, {
        runs: [...(this.state.runs ?? []), run].slice(-50),
        lastError: '',
      });
      if (!partial.ok) return { ok: false, code: 'STATE_WRITE_FAILED', error: `部分完成状态写入失败：${String(partial.error?.message ?? partial.error)}`, requests };
      if (deferred) {
        try { await this.store.journal({ op: 'deep-consolidation-deferred', ids: remaining.slice(0, 20), count: remaining.length, code: 'PARTIAL_INPUT_BUDGET' }); } catch { /* ignore */ }
      }
      try { await this.store.journal({ op: 'deep-consolidate', ...run, errors: run.errors.slice(0, 3) }); } catch { /* ignore */ }
      this.lastRunResult = run;
      return { ok: true, run, remaining: remaining.length, plan: { duplicates: plan.duplicates.length, associations: plan.associations.length, corrections: plan.corrections.length, noChanges: plan.noChanges } };
    } catch (error) {
      const message = String(error?.message ?? error);
      const c = this.state.consolidation ?? (this.state.consolidation = {});
      const record = recordKey ? (c.batches ?? []).find((item) => item.key === recordKey) : null;
      if (record) await this._failBatchRecord(c, record, error, { reason, requests: 0, attempts: 0, durationMs: this.now().getTime() - startedMs, finish: 'error' });
      this.logger?.warn?.(`[dsh-memory-feiyu] 深度整合批次失败：${message}`);
      return { ok: false, error: message, code: String(error?.code ?? 'CONSOLIDATION_FAILED') };
    } finally {
      await this._unlock();
    }
  }

  /**
   * 相关旧记忆候选：对每条新增记忆用现有本地向量检索（active/archive，经索引校验）找相似旧记录，
   * 本地向量不可用或无命中时退回现有关键词检索；排除本批自身、已删除与重复；按预算限制数量。
   */
  async _collectCandidates(batch, byId) {
    const maxCandidates = Math.max(0, Number(this.config.deepConsolidationCandidateMax ?? 20));
    if (maxCandidates === 0) return [];
    const batchIds = new Set(batch.map((entry) => entry.id));
    const scores = new Map();
    // 与统一检索一致的“纯向量候选”门槛：低于该相似度且关键词也没命中的向量结果视为弱相关，不带入候选。
    const vectorOnlyMin = Math.max(0, Number(this.config.embeddingVectorOnlyMin ?? 0.62));
    const addHit = (id, score, via) => {
      if (!id || batchIds.has(id)) return;
      const entry = byId.get(id);
      if (!entry || entry.status === 'deleted') return;
      const current = scores.get(id);
      if (!current || score > current.score) scores.set(id, { entry, score, via });
    };
    for (const entry of batch) {
      const query = `${String(entry.summary ?? '')} ${String(entry.content ?? '')}`.slice(0, 400);
      const localKeywords = new Set();
      try {
        const found = await this.store.search(query, { includeArchived: true, limit: 5 });
        for (const item of found ?? []) localKeywords.add(item.id);
      } catch { /* 关键词检索失败不影响 */ }
      if (typeof this.retriever?.recall === 'function') {
        const result = await this.retriever.recall(query, { accept: (hit) => hit?.source === 'active' || hit?.source === 'archive' }).catch(() => null);
        for (const hit of result?.hits ?? []) {
          const sim = Number(hit.sim ?? 0);
          if (sim < vectorOnlyMin && !localKeywords.has(hit.id)) continue;
          addHit(hit.id, sim, 'vector');
        }
      }
      for (const id of localKeywords) addHit(id, 0.5, 'keyword');
    }
    return [...scores.values()]
      .sort((a, b) => b.score - a.score || String(a.entry.id).localeCompare(String(b.entry.id)))
      .slice(0, maxCandidates)
      .map((item) => ({ ...item.entry, candidateVia: item.via }));
  }

  /**
   * 应用整合建议（非破坏性）：
   * - associations → store.link（双向关联）；
   * - corrections（模型标记 explicit 且校验通过）→ store.supersede（旧条目转历史并指向新条目）；
   * - duplicates 只记录，不合并、不删除、不改写原文。
   * 冷库只读：写入前同时检查双方是否归档，避免先改活跃侧再因归档侧不可编辑形成半截关联。
   * 每个操作成功后立即严格持久化 appliedOps；真实存储故障进入 writeErrors，由批次保留计划后重试。
   */
  async _applyConsolidationOps(plan, options = {}) {
    const result = { links: 0, superseded: 0, repaired: 0, skippedApplied: 0, conflicts: 0, skippedOps: 0, skipped: [], errors: [], writeErrors: [] };
    let c = this.state.consolidation ?? (this.state.consolidation = {});
    if (!c.appliedOps || typeof c.appliedOps !== 'object') c.appliedOps = {};
    const mark = async (key) => {
      const next = structuredClone(c);
      next.appliedOps = { ...(next.appliedOps ?? {}), [key]: this._stamp() };
      const keys = Object.keys(next.appliedOps);
      if (keys.length > 2000) {
        const keep = new Set(keys.slice(-2000));
        next.appliedOps = Object.fromEntries(Object.entries(next.appliedOps).filter(([name]) => keep.has(name)));
      }
      const committed = await this._commitConsolidation(next);
      if (!committed.ok) {
        throw Object.assign(new Error(`操作标记持久化失败：${String(committed.error?.message ?? committed.error)}`), { code: 'STATE_WRITE_FAILED' });
      }
      c = next;
    };
    const skip = (kind, item, reason) => {
      result.skippedOps += 1;
      result.skipped.push({ kind, ...item, reason });
    };
    const unchanged = entry => options.hashes?.[entry.id] === planSourceHash(entry);
    const stale = '计划来源已修改或缺少原始指纹，跳过过期操作';
    const isArchived = (entry) => Boolean(entry?.archivedAt);
    const isDeleted = (entry) => !entry || entry.status === 'deleted';

    for (const item of plan.associations) {
      const key = `link:${[item.from, item.to].sort().join('>')}`;
      if (c.appliedOps[key]) { result.skippedApplied += 1; continue; }
      try {
        const [a, b] = await Promise.all([this.store.get(item.from), this.store.get(item.to)]);
        if (isDeleted(a) || isDeleted(b)) { skip('link', { from: item.from, to: item.to }, '来源已删除或不存在'); continue; }
        // 必须检查双方：store.link 分两次 update，先写活跃侧再写归档侧会留下半截关联。
        if (isArchived(a) || isArchived(b)) { skip('link', { from: item.from, to: item.to }, '归档条目只读，跳过双向关联'); continue; }
        if (!unchanged(a) || !unchanged(b)) { skip('link', item, stale); continue; }
        if ((a.related ?? []).includes(b.id) && (b.related ?? []).includes(a.id)) { await mark(key); result.skippedApplied += 1; continue; }
        await this.store.link(item.from, item.to);
        await mark(key);
        result.links += 1;
      } catch (error) {
        result.writeErrors.push({ op: 'link', from: item.from, to: item.to, message: String(error?.message ?? error), code: String(error?.code ?? '') });
      }
    }

    for (const item of plan.corrections) {
      const key = `supersede:${item.oldId}>${item.newId}`;
      if (c.appliedOps[key]) { result.skippedApplied += 1; continue; }
      try {
        const [oldEntry, newEntry] = await Promise.all([this.store.get(item.oldId), this.store.get(item.newId)]);
        if (isDeleted(oldEntry) || isDeleted(newEntry)) { skip('supersede', { oldId: item.oldId, newId: item.newId }, '来源已删除或不存在'); continue; }
        if (isArchived(oldEntry) || isArchived(newEntry)) { skip('supersede', { oldId: item.oldId, newId: item.newId }, '归档条目只读，跳过替代'); continue; }
        if (!unchanged(oldEntry) || !unchanged(newEntry)) { skip('supersede', item, stale); continue; }
        if (oldEntry.validity === 'historical' || oldEntry.supersededBy) {
          if (oldEntry.supersededBy === newEntry.id) {
            // 已执行过第一步（旧条目已标记），但第二步（新条目的 supersedes/related）可能在上次只写了一半：
            // 检查完整性，缺失时重跑 store.supersede 补齐（第一步值相同不会变化）。
            const complete = newEntry.supersedes === oldEntry.id && (newEntry.related ?? []).includes(oldEntry.id);
            if (!complete) {
              await this.store.supersede(oldEntry.id, newEntry.id, oneLine(String(item.reason ?? ''), 100));
              result.repaired += 1;
            }
            await mark(key);
            result.skippedApplied += 1;
            continue;
          }
          result.conflicts += 1;
          result.errors.push(`替代冲突：${oldEntry.id} 已被 ${oldEntry.supersededBy || '历史'} 替代，不自动改判`);
          continue;
        }
        if (newEntry.validity === 'historical' || newEntry.supersededBy || oldEntry.supersedes === newEntry.id
          || (newEntry.supersedes && newEntry.supersedes !== oldEntry.id)) {
          // 新条目已是历史、已替代过别的条目（supersedes 为单值，不能被覆盖），或与旧条目构成反向替代 → 只记录。
          result.conflicts += 1;
          result.errors.push(`替代冲突：${newEntry.id} 已是历史或已替代其他条目，不自动改判`);
          continue;
        }
        if (newEntry.supersedes === oldEntry.id) { await mark(key); result.skippedApplied += 1; continue; }
        await this.store.supersede(oldEntry.id, newEntry.id, oneLine(String(item.reason ?? ''), 100));
        await mark(key);
        result.superseded += 1;
      } catch (error) {
        result.writeErrors.push({ op: 'supersede', oldId: item.oldId, newId: item.newId, message: String(error?.message ?? error), code: String(error?.code ?? '') });
      }
    }
    return result;
  }

  /**
   * 给没有关联的回忆录条目补上结构化记忆 ID。
   * 用正文 bigram 覆盖率判断“这段回忆说的是哪几条记忆”，不做语义臆断。
   */
  async enrichMemoirLinks(options = {}) {
    if (!this.memoir) return { linked: 0, checked: 0 };
    const minScore = Number(options.minScore ?? 0.22);
    const perItem = Math.max(1, Number(options.perItem ?? 3));
    const active = await this.store.listActive();
    if (active.length === 0) return { linked: 0, checked: 0 };
    const items = await this.memoir.list();
    let linked = 0;
    let checked = 0;
    for (const item of items) {
      if ((item.related ?? []).length > 0) continue;
      checked += 1;
      const text = `${item.title ?? ''}\n${item.course ?? ''}\n${item.background ?? ''}`;
      const scored = active
        .map((entry) => ({ id: entry.id, score: bigramOverlap(text, entry.content) }))
        .filter((candidate) => candidate.score >= minScore)
        .sort((a, b) => b.score - a.score)
        .slice(0, perItem);
      if (scored.length === 0) continue;
      try {
        await this.memoir.update(item.id, { related: scored.map((candidate) => candidate.id) }, 'link-memories');
        linked += 1;
      } catch (error) {
        this.logger?.warn?.(`[dsh-memory-feiyu] 回忆 ${item.id} 关联写入失败: ${String(error?.message ?? error)}`);
      }
    }
    return { linked, checked };
  }

  /** 合并多条记忆：新建合并条目，把来源标记为历史。 */  async mergeEntries(ids, options = {}) {
    const list = [];
    for (const id of ids ?? []) {
      const entry = await this.store.get(id);
      if (entry) list.push(entry);
    }
    if (list.length < 2) return { merged: false, reason: 'need-two-entries' };
    const plan = planMergeLocal(list);
    const created = await this.store.add({
      content: plan.content,
      summary: plan.summary,
      tags: plan.tags,
      importance: plan.importance,
      affect: plan.affect,
      category: plan.category,
      related: plan.related,
      mergedFrom: plan.mergedFrom,
      sourceType: 'deep',
      curatorOp: 'deep-merge',
      context: `merge:${String(options.reason ?? 'deep').slice(0, 80)}`,
      dedupe: true,
    });
    for (const entry of list) {
      await this.store.update(entry.id, { validity: 'historical', supersededBy: created.id }, `merged-into:${created.id}`);
    }
    const totals = { ...this.state.totals, merged: (this.state.totals?.merged ?? 0) + 1 };
    await this._writeState({ totals });
    await this.store.journal?.({ op: 'deep-merge', into: created.id, from: plan.mergedFrom });
    return { merged: true, entry: created, mergedFrom: plan.mergedFrom };
  }

  /** 把过期的“近期状态”类记忆标记为失效（不删除，保留历史）。 */
  async expireTransient(now = this.now()) {
    const ttl = Number(this.config.deepTransientTtlHours ?? 720);
    const active = await this.store.listActive();
    const targets = active.filter((entry) => shouldExpire(entry, now, ttl));
    let expired = 0;
    for (const entry of targets) {
      try {
        await this.store.update(entry.id, { validity: 'expired', validUntil: entry.createdAt }, 'ttl-transient');
        expired += 1;
      } catch (error) {
        this.logger?.warn?.(`[dsh-memory-feiyu] 标记过期失败 ${entry.id}: ${String(error?.message ?? error)}`);
      }
    }
    if (expired > 0) {
      const totals = { ...this.state.totals, expired: (this.state.totals?.expired ?? 0) + expired };
      await this._writeState({ totals });
    }
    return { expired, ids: targets.map((entry) => entry.id) };
  }

  /** 跑一次增量（供工具与定时器调用）。 */
  async runIncremental(reason = 'manual') {
    if (this._running) return { skipped: true, reason: 'already-running' };
    this._running = this._runIncremental(reason).finally(() => { this._running = null; });
    return this._running;
  }

  async _runIncremental(reason) {
    const info = await this.pending();
    if (!info.ok) return { skipped: true, reason: info.reason };
    if (info.pendingTurns === 0) return { skipped: true, reason: 'no-pending' };
    const lock = await this._lock();
    if (!lock) return { skipped: true, reason: 'locked' };
    const startedAt = this._stamp();
    const summary = { sessions: 0, turns: 0, added: 0, updated: 0, memoir: 0, memoirLinks: 0, errors: [] };
    try {
      const limit = Math.max(1, Number(this.config.deepMaxSessionsPerRun ?? 6));
      const engine = this.curator?.callLlm ? 'llm' : 'rule';
      for (const session of info.sessions.slice(0, limit)) {
        const result = await this.ingestSession({ sessionId: session.header.id, turns: session.turns, engine });
        summary.sessions += 1;
        summary.turns += result.turns;
        summary.added += result.added;
        summary.updated += result.updated;
        summary.memoir += result.memoir;
        summary.memoirLinks += Number(result.memoirLinks ?? 0);
        summary.errors.push(...result.errors);
      }
      summary.expired = (await this.expireTransient()).expired;
      const run = { at: startedAt, reason, ...summary, errors: summary.errors.slice(0, 20) };
      const runs = [...(this.state.runs ?? []), run].slice(-50);
      const totals = {
        ...this.state.totals,
        turns: (this.state.totals?.turns ?? 0) + summary.turns,
        runs: (this.state.totals?.runs ?? 0) + 1,
      };
      await this._writeState({ runs, totals, pendingTurns: 0, lastError: '' });
      await this.store.journal?.({ op: 'deep-incremental', reason, ...run });
      this.lastRunResult = run;
      return { ok: true, run };
    } catch (error) {
      const message = String(error?.message ?? error);
      await this._writeState({ lastError: message }).catch(() => {});
      return { ok: false, error: message };
    } finally {
      await this._unlock();
    }
  }

  async status() {
    // 2.4.2：状态展示前先同步一次待处理队列（按 journal 偏移，成本低），保证“待处理新增”数字是最新的。
    await this._syncAddQueue().catch(() => {});
    const [active, memoirStats] = await Promise.all([
      this.store.listActive(),
      this.memoir ? this.memoir.stats() : Promise.resolve(null),
    ]);
    const coverage = coverageOf(active);
    return {
      version: DEEP_VERSION,
      enabled: this.config.deepEnabled !== false,
      incrementalEnabled: this.config.deepIncrementalEnabled !== false,
      consolidationEnabled: this.config.deepConsolidationEnabled !== false,
      cursors: Object.keys(this.state.cursors ?? {}).length,
      processedSlices: Object.keys(this.state.processed ?? {}).length,
      legacyCursors: Object.values(this.state.cursors ?? {}).filter((cursor) => Number(cursor?.schema) < DEEP_SCHEMA).length,
      pendingTurns: Number(this.state.pendingTurns ?? 0),
      tasks: this.taskSummary(),
      diagnostics: this.state.diagnostics ?? null,
      totals: this.state.totals,
      consolidation: {
        ...this.state.consolidation,
        deferred: this._deferredBatchIds(this.state.consolidation),
        pending: this._pendingConsolidation(this.state.consolidation),
      },
      lastRuns: (this.state.runs ?? []).slice(-5).reverse(),
      lastError: this.state.lastError ?? '',
      coverage,
      memoir: memoirStats,
      lastRunResult: this.lastRunResult,
    };
  }

  async close() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this._writeChain.catch(() => {});
  }
}

/** 本地合并计划：与 lifecycle.planMerge 等价，但避免额外 import 开销。 */
function planMergeLocal(list) {
  const ordered = [...list].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.id).localeCompare(String(b.id)));
  const tags = [...new Set(ordered.flatMap((entry) => entry.tags ?? []))];
  const related = [...new Set(ordered.flatMap((entry) => [entry.id, ...(entry.related ?? [])]))];
  const counts = new Map();
  for (const entry of ordered) {
    const id = String(entry.category ?? '').trim();
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const category = counts.size > 0 ? [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0] : '';
  return {
    content: ordered.map((entry) => `【并入 ${entry.id}】${String(entry.content ?? '').trim()}`).join('\n'),
    summary: `合并：${ordered.map((entry) => entry.summary || entry.id).join('；')}`.slice(0, 120),
    tags,
    related,
    category,
    importance: Math.max(...ordered.map((entry) => Math.max(0, Math.min(3, Number(entry.importance ?? 1) || 0)))),
    affect: Math.max(...ordered.map((entry) => normalizeAffect(entry.affect))),
    mergedFrom: ordered.map((entry) => entry.id),
  };
}

export { renderTaxonomyTree, categoryPath, normalizeCategory };
