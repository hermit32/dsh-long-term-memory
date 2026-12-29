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

export const DEEP_CONSOLIDATE_SYSTEM_PROMPT = [
  '你是私人工作区的记忆整合师。任务：通读当前长期记忆、分类覆盖、短期记忆目录与共同回忆录，',
  '找出遗漏、重复、冲突与可以补全的细节，然后给出可以直接落库的整合操作。',
  '',
  '你会分两轮工作：',
  '第一轮输出“分析”（gaps/duplicates/corrections/associations/memoirSuggestions）；',
  '第二轮输出“操作”（memories/memoir/links/invalidate），只写能被证据支持的改动。',
  '',
  '原则：',
  '1. 补全优先于新增：能挂到已有记忆上的细节，用 op="update" 补进正文，不要造新条目。',
  '2. 去重要给出具体 ID；合并由系统执行，你只指出哪些 ID 应该合并。',
  '3. 纠错要写明旧说法、新说法与依据；旧条目用 invalidate 或 update 标记历史。',
  '4. 跨会话关联用 links；关联理由写进 associations。',
  '5. 不得虚构；不得把助手生成的内容当用户事实；不得恢复已被删除的记忆。',
  '6. 近期情绪/临时状态要标注时效，不写成永久人格。',
  '7. 密码、令牌、密钥一律不写。',
  '',
  '分类只能取以下二级分类 ID：',
  taxonomyChoices(),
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

/** 第一轮：上下文深度分析。 */
export function buildAnalyzeInput(input = {}) {
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const memoir = Array.isArray(input.memoir) ? input.memoir : [];
  const coverage = input.coverage ?? coverageOf(entries);
  const missing = (coverage.missing ?? []).map((id) => `${id}（${categoryPath(id)}）`);
  const parts = [
    '## 当前长期记忆',
    String(input.summary ?? '（暂无）').slice(0, 20000),
    '',
    '## 分类覆盖（count=已有条数）',
    Object.entries(coverage.counts ?? {}).map(([id, count]) => `- ${categoryPath(id)}：${count}`).join('\n'),
    missing.length > 0 ? `\n空分类：${missing.join('、')}` : '',
    '',
    '## 有效短期记忆目录',
    entries.length > 0 ? entries.map(memoryCatalogLine).join('\n') : '（暂无）',
    '',
    '## 已失效 / 历史条目（只列 ID，不要恢复）',
    (input.invalidated ?? []).map((entry) => `- ${entry.id} · ${validityOf(entry)} · ${oneLine(entry.summary ?? '', 60)}`).join('\n') || '（无）',
    '',
    '## 共同回忆录目录',
    memoir.length > 0 ? memoir.map(memoirCatalogLine).join('\n') : '（暂无）',
    '',
    '## 已遗忘内容（不可恢复，只列哈希前 8 位）',
    (input.forgottenHashes ?? []).map((hash) => `- ${String(hash).slice(0, 8)}`).join('\n') || '（无）',
    '',
    '请输出第一轮“分析”JSON：',
    '{',
    '  "gaps": [{ "category": "分类ID", "missingInfo": "缺什么", "probe": "在哪些记忆里可能找到" }],',
    '  "duplicates": [{ "ids": ["mem-x", "mem-y"], "reason": "为什么重复" }],',
    '  "corrections": [{ "id": "mem-x", "issue": "旧说法的问题", "fix": "应改成什么", "evidence": "依据" }],',
    '  "associations": [{ "from": "mem-x", "to": "mem-y", "why": "关联理由" }],',
    '  "memoirSuggestions": [{ "title": "建议的回忆标题", "ids": ["mem-x"], "why": "为什么值得纪念" }],',
    '  "background": [{ "id": "mem-x", "details": "可以补的前因后果/情感变化/相关细节" }]',
    '}',
  ];
  return parts.filter((part) => part !== '').join('\n');
}

/** 第二轮：根据分析给出可落库操作。 */
export function buildConsolidateInput(input = {}) {
  const analysis = input.analysis ?? {};
  const relevant = Array.isArray(input.relevantEntries) ? input.relevantEntries : [];
  const parts = [
    '## 第一轮分析结果',
    JSON.stringify(analysis, null, 2).slice(0, 16000),
    '',
    '## 相关记忆全文（可引用、可更新）',
    relevant.map((entry) => [
      `### ${entry.id} · ${entry.category ? categoryPath(entry.category) : '未分类'} · ${entry.createdAt}`,
      String(entry.content ?? '').slice(0, 3000),
    ].join('\n')).join('\n\n') || '（无）',
    '',
    '## 当前长期记忆',
    String(input.summary ?? '（暂无）').slice(0, 16000),
    '',
    '## 共同回忆录（可补充后续）',
    (input.memoir ?? []).map((item) => `- ${item.id} · ${String(item.at ?? '').slice(0, 10)} · ${oneLine(item.title ?? '', 50)} · 后续：${oneLine(item.followup ?? '', 80) || '无'}`).join('\n') || '（无）',
    '',
    '请输出第二轮“操作”JSON（结构同增量提取）：',
    '{ "memories": [...], "memoir": [...], "links": [...], "invalidate": [...] }',
  ];
  return fitTextToBudget(parts.join('\n'), {
    maxBytes: Math.max(8000, Number(input.budgetBytes ?? 64000)),
    maxTokens: Math.max(2000, Number(input.budgetTokens ?? 16000)),
    suffix: '\n（输入因预算截断）',
  });
}

/** 从模型输出里抽取 JSON 对象；容忍代码围栏与前后说明文字。 */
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

function emptyState() {
  return {
    version: DEEP_VERSION,
    schema: DEEP_SCHEMA,
    updatedAt: null,
    cursors: {},
    processed: {},
    totals: { turns: 0, memories: 0, updated: 0, merged: 0, memoir: 0, memoirLinks: 0, links: 0, invalidated: 0, expired: 0, runs: 0, consolidated: 0, failed: 0 },
    runs: [],
    consolidation: { lastRunAt: null, lastEntryCount: 0, runsToday: 0, day: '' },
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
    return this;
  }

  async _readState() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
      this.state = { ...emptyState(), ...parsed, totals: { ...emptyState().totals, ...(parsed.totals ?? {}) }, consolidation: { ...emptyState().consolidation, ...(parsed.consolidation ?? {}) } };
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

  _writeState(patch = {}) {
    this.state = { ...this.state, ...patch, version: DEEP_VERSION, updatedAt: new Date().toISOString() };
    // processed 只保留最近 40000 条，防止状态文件无限膨胀。
    const keys = Object.keys(this.state.processed ?? {});
    if (keys.length > 40000) {
      const keep = new Set(keys.slice(-40000));
      this.state.processed = Object.fromEntries(Object.entries(this.state.processed).filter(([key]) => keep.has(key)));
    }
    const text = `${JSON.stringify(this.state, null, 2)}\n`;
    this._writeChain = this._writeChain.then(async () => {
      const tmp = path.join(this.store.memoryDir, `.deepmem.json.${process.pid}.${Date.now()}.tmp`);
      await fs.writeFile(tmp, text, 'utf8');
      await fs.rename(tmp, this.stateFile);
    }).catch((error) => this.logger?.warn?.(`[dsh-memory-feiyu] deepmem.json 写入失败: ${String(error?.message ?? error)}`));
    return this._writeChain;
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

  /* --------------------- 定时整合 --------------------- */

  async dueConsolidation() {
    if (this.config.deepEnabled === false || this.config.deepConsolidationEnabled === false) {
      return { due: false, reason: 'disabled' };
    }
    // 失败退避：模型不可用/输出不可解析时不要每次启动都重试。
    // 退避记录绑定路由身份：换了模型（provider/model 不同）就不再沿用旧失败。
    const routeKey = this._routeKey();
    const failure = this.state.consolidation?.failure;
    if (failure?.nextRetryAt && Date.parse(failure.nextRetryAt) > Date.now()
      && (!failure.routeKey || failure.routeKey === routeKey)
      // 之前因为"没有可用路由"失败时，一旦路由恢复就应立即允许重试。
      && !(failure.code === 'NO_ROUTE' && routeKey)) {
      return { due: false, reason: 'failure-backoff', nextRetryAt: failure.nextRetryAt, routeKey: failure.routeKey };
    }
    const day = this._stamp().slice(0, 10);
    const state = this.state.consolidation ?? {};
    let runsToday = Number(state.runsToday ?? 0);
    if (state.day !== day) runsToday = 0;
    if (runsToday >= Number(this.config.deepConsolidationRunsPerDay ?? 2)) return { due: false, reason: 'daily-limit' };
    const lastAt = state.lastRunAt ? Date.parse(state.lastRunAt) : 0;
    const intervalMs = Number(this.config.deepConsolidationIntervalHours ?? 72) * 3_600_000;
    if (lastAt && Date.now() - lastAt < intervalMs) return { due: false, reason: 'interval' };
    // 首次启用（从未整合过）先只建基线：把"当前已有的条目"视为已整合过的背景，
    // 只有基线之后新增的条目才计入阈值——避免插件一加载就把历史全量整合一遍。
    if (!lastAt) {
      if (!state.baselineAt) {
        const baselineAt = this._stamp();
        await this._writeState({ consolidation: { ...state, baselineAt, baselineReason: 'first-load' } }).catch(() => {});
        await this.store.journal?.({ op: 'deep-consolidation-baseline', baselineAt, entries: (await this.store.listActive()).length }).catch(() => {});
        return { due: false, reason: 'baseline-established', baselineAt };
      }
      const active = await this.store.listActive();
      const newSinceBaseline = active.filter((entry) => Date.parse(entry.createdAt ?? '') > Date.parse(state.baselineAt)).length;
      const threshold = Number(this.config.deepConsolidationMinEntries ?? 12);
      if (newSinceBaseline < threshold) {
        return { due: false, reason: 'below-threshold', newEntries: newSinceBaseline, threshold, baselineAt: state.baselineAt };
      }
      return { due: true, reason: 'threshold', newEntries: newSinceBaseline, baselineAt: state.baselineAt };
    }
    const active = await this.store.listActive();
    const newSince = active.filter((entry) => Date.parse(entry.createdAt ?? '') > lastAt).length;
    const threshold = Number(this.config.deepConsolidationMinEntries ?? 12);
    if (newSince < threshold) return { due: false, reason: 'below-threshold', newEntries: newSince, threshold };
    return { due: true, reason: 'threshold', newEntries: newSince };
  }

  /**
   * 周期深度整合：多轮模型分析 → 操作 → 落库。
   * 失败时保留现状，不推进整合时间戳。
   */
  async runConsolidation(reason = 'manual') {
    if (this._running) return { skipped: true, reason: 'already-running' };
    this._running = this._runConsolidation(reason).finally(() => { this._running = null; });
    return this._running;
  }

  async _runConsolidation(reason) {
    const startedAt = this._stamp();
    const lock = await this._lock();
    if (!lock) return { skipped: true, reason: 'locked' };
    try {
      const [active, invalid, summary, memoirItems] = await Promise.all([
        this.store.listActive(),
        this.store.listAll(true, true).then((all) => all.filter((entry) => !isEffective(entry, this.now()))),
        this.store.readSummary(),
        this.memoir ? this.memoir.list() : Promise.resolve([]),
      ]);
      const coverage = coverageOf(active);
      const analyzeInput = buildAnalyzeInput({
        summary,
        entries: active,
        coverage,
        invalidated: invalid,
        memoir: memoirItems,
        forgottenHashes: (this.store.longTermForgotten?.() ?? []).map((item) => item.hash),
      });
      if (!this.curator?.callLlm) return { skipped: true, reason: 'llm-unavailable' };
      const maxTokens = Number(this.config.deepMaxOutputTokens ?? 4000);
      const effort = this._effortForRoute();
      const timeoutMs = Number(this.config.deepTimeoutMs ?? 180000);
      let analyze;
      try {
        analyze = await this.curator.callLlm(DEEP_CONSOLIDATE_SYSTEM_PROMPT, analyzeInput, Math.min(maxTokens, 4000), 'memory-deep-analyze', {
          ...(effort ? { reasoningEffort: effort } : {}),
          timeoutMs,
        });
      } catch (error) {
        await this._noteEffortSupport(error);
        throw error;
      }
      if (analyze?.skipped) {
        if (String(analyze.reason ?? '') === 'no-route') {
          const failure = {
            count: Number(this.state.consolidation?.failure?.count ?? 0) + 1,
            at: this._stamp(),
            nextRetryAt: new Date(Date.now() + 5 * 60_000).toISOString(),
            error: 'no-route: 后台记忆模型路由不可用',
            code: 'NO_ROUTE',
            routeKey: '',
          };
          await this._writeState({ consolidation: { ...(this.state.consolidation ?? {}), failure } }).catch(() => {});
        }
        return { skipped: true, reason: analyze.reason ?? 'llm-skipped' };
      }
      const analysis = extractDeepJson(analyze?.text);
      if (!analysis) {
        const parseError = new Error(`整合分析输出无法解析为 JSON（${String(analyze?.text ?? '').length} chars）`);
        parseError.code = 'JSON_PARSE_FAILED';
        throw parseError;
      }
      const mentioned = new Set();
      for (const key of ['corrections', 'duplicates', 'background', 'associations', 'memoirSuggestions']) {
        for (const item of Array.isArray(analysis?.[key]) ? analysis[key] : []) {
          for (const id of [item?.id, ...(Array.isArray(item?.ids) ? item.ids : []), item?.from, item?.to]) {
            if (typeof id === 'string' && /^mem-[0-9a-f]{8}$/.test(id)) mentioned.add(id);
          }
        }
      }
      const relevant = active.filter((entry) => mentioned.has(entry.id));
      const relevantEntries = relevant.length > 0 ? relevant.slice(0, 60) : active.slice(-40);
      const consolidateInput = buildConsolidateInput({
        analysis,
        relevantEntries,
        summary,
        memoir: memoirItems.slice(-30),
        budgetBytes: Number(this.config.deepMaxBytes ?? 48000),
        budgetTokens: Number(this.config.deepMaxTokens ?? 12000),
      });
      let consolidate;
      try {
        consolidate = await this.curator.callLlm(DEEP_CONSOLIDATE_SYSTEM_PROMPT, consolidateInput, maxTokens, 'memory-deep-consolidate', {
          ...(effort ? { reasoningEffort: effort } : {}),
          timeoutMs,
        });
      } catch (error) {
        await this._noteEffortSupport(error);
        throw error;
      }
      if (consolidate?.skipped) return { skipped: true, reason: consolidate.reason ?? 'llm-skipped' };
      const consolidated = extractDeepJson(consolidate?.text);
      if (!consolidated) {
        const parseError = new Error(`整合操作输出无法解析为 JSON（${String(consolidate?.text ?? '').length} chars）`);
        parseError.code = 'JSON_PARSE_FAILED';
        throw parseError;
      }
      const parsed = consolidated;
      const knownIds = new Set(active.map((entry) => entry.id));
      const { ops, errors } = validateDeepOps({ ...parsed, links: [...(parsed.links ?? []), ...((analysis.associations ?? []).map((item) => ({ from: item?.from, to: item?.to })))] }, {
        knownIds,
        forgottenTexts: (this.store.longTermForgotten?.() ?? []).map((item) => item.text ?? ''),
        maxOps: Number(this.config.deepMaxOpsPerCall ?? 16),
        maxContentBytes: Number(this.config.deepMaxContentBytes ?? 12000),
      });
      // 分析里指出的重复记忆：交给系统合并（保留信息最全的一条）。
      let merged = 0;
      for (const group of Array.isArray(analysis.duplicates) ? analysis.duplicates : []) {
        const ids = (Array.isArray(group?.ids) ? group.ids : []).filter((id) => knownIds.has(id));
        if (ids.length < 2) continue;
        try {
          const result = await this.mergeEntries(ids, { reason: `deep-consolidate:${oneLine(group?.reason ?? '', 60)}` });
          if (result?.merged) merged += 1;
        } catch (error) {
          errors.push(`合并失败 ${ids.join(',')}：${String(error?.message ?? error)}`);
        }
      }
      const applied = await this.applyOps(ops, { reason: 'deep-consolidate' });
      const expired = await this.expireTransient();
      const day = this._stamp().slice(0, 10);
      const consolidation = {
        lastRunAt: this._stamp(),
        lastEntryCount: active.length,
        day,
        runsToday: (this.state.consolidation?.day === day ? Number(this.state.consolidation?.runsToday ?? 0) : 0) + 1,
        lastReason: reason,
        failure: null,
        lastAnalysis: {
          gaps: (analysis.gaps ?? []).length,
          duplicates: (analysis.duplicates ?? []).length,
          corrections: (analysis.corrections ?? []).length,
          associations: (analysis.associations ?? []).length,
          memoirSuggestions: (analysis.memoirSuggestions ?? []).length,
        },
      };
      const run = {
        at: startedAt,
        reason,
        route: this._routeKey(),
        added: applied.added,
        updated: applied.updated,
        merged,
        memoir: applied.memoir,
        links: applied.links,
        memoirLinks: applied.memoirLinks ?? 0,
        invalidated: applied.invalidated,
        expired: expired.expired,
        errors: [...errors, ...applied.errors].slice(0, 20),
      };
      const runs = [...(this.state.runs ?? []), run].slice(-50);
      // merged / expired 已在 mergeEntries / expireTransient 内累计，这里不再重复加。
      const totals = {
        ...this.state.totals,
        runs: (this.state.totals?.runs ?? 0) + 1,
        consolidated: (this.state.totals?.consolidated ?? 0) + 1,
      };
      await this._writeState({ consolidation, runs, totals, lastError: '' });
      await this._noteDiagnostic({ kind: 'success', code: 'CONSOLIDATION_OK', route: this._routeKey() });
      await this.store.journal?.({ op: 'deep-consolidate', reason, ...run });
      this.lastRunResult = run;
      return { ok: true, run, analysis, ops };
    } catch (error) {
      const message = String(error?.message ?? error);
      // 失败退避：30 分钟起，逐次翻倍，封顶 6 小时；避免每次启动都打一次注定失败的请求。
      const previous = this.state.consolidation?.failure;
      const count = Number(previous?.count ?? 0) + 1;
      const backoffMs = Math.min(6 * 3_600_000, 30 * 60_000 * 2 ** Math.min(count - 1, 6));
      const failure = {
        count,
        at: this._stamp(),
        nextRetryAt: new Date(Date.now() + backoffMs).toISOString(),
        error: message.slice(0, 300),
        code: String(error?.code ?? 'CONSOLIDATION_FAILED'),
        routeKey: this._routeKey(),
      };
      const consolidation = { ...(this.state.consolidation ?? {}), failure };
      await this._writeState({ lastError: message, consolidation }).catch(() => {});
      await this._noteDiagnostic({ kind: 'error', code: failure.code, message, route: failure.routeKey }).catch(() => {});
      this.logger?.warn?.(`[dsh-memory-feiyu] 深度整合失败（第 ${count} 次）：${message}`);
      return { ok: false, error: message, nextRetryAt: failure.nextRetryAt };
    } finally {
      await this._unlock();
    }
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
      summary.turns;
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
      consolidation: this.state.consolidation,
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
