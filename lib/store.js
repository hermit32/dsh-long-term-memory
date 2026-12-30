/**
 * 原始记忆存储、摘要版本、归档和日志。
 * 纯 Node 实现，不依赖 DSH，便于测试与跨重启恢复。
 *
 * 可靠性约定：
 * - 单条坏记录不会拖垮整个库：读取时逐块解析，坏块隔离并写诊断；有坏块时拒绝
 *   会重写原文件的写操作，绝不静默覆盖原始数据。
 * - state.json 损坏不会静默回默认：先隔离坏文件，再从 .bak / 墓碑日志 / 历史目录恢复。
 * - 墓碑以 append-only `tombstones.jsonl` 为准，不再按固定 100 条丢弃。
 * - 多文件操作采用“先写安全侧，再写索引/状态”的顺序，并在启动时对账。
 * @module dsh-memory-feiyu/store
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { byteLength, normalizeTags, oneLine, bigramSketch, sketchOverlap } from './text.js';
import { searchMemories } from './search.js';
import { selectArchiveCandidates } from './activity.js';
import { normalizeCategory } from './taxonomy.js';
import {
  normalizeAffect,
  normalizeConfidence,
  normalizeEvidenceType,
  normalizeValidity,
  VALIDITY_VALUES,
} from './lifecycle.js';
import {
  forgottenFingerprint,
  lockChangedBlocks,
  lockSummaries,
  parseLockBlocks,
  removeBlock,
  removeParagraph,
  removedLeafBlocks,
  scrubSummaryForDeleted,
  sha256 as summarySha256,
  unlockBlock,
  validateLongTermSummary,
  validateLockedBlocks,
} from './summary.js';

export const RAW_HEADER = '<!-- feiyu-raw v1 · 由 dsh-memory-feiyu 管理 -->';
export const SUMMARY_HEADER = '<!-- feiyu-summary v1 · 由 dsh-memory-feiyu 管理 -->';
export const ARCHIVE_HEADER = '<!-- feiyu-archive v1 · 由 dsh-memory-feiyu 管理，历史记录不删除 -->';
export const ENTRY_ID_RE = /^mem-[0-9a-f]{8}$/;
const ENTRY_HEADING_RE = /^## (mem-[0-9a-f]{8})\s*$/;
const ANY_HEADING_RE = /^##\s+(.*)$/;
const SUMMARY_VERSION_RE = /^(\d{4,})\.md$/;

const DEFAULT_STATE = Object.freeze({
  version: 2,
  summaryVersion: 0,
  summaryMode: 'auto',
  summaryHash: '',
  totalAdded: 0,
  revisionSeq: 0,
  // 兼容旧版；新版以 tombstones.jsonl 为准，这里只是快照。
  tombstones: [],
  // 用户明确从长期记忆中删除的内容；自动合成不得重新写入。
  longTermForgotten: [],
});

/** 墓碑不再按固定条数丢弃；旧 state 中的 tombstones 全量读取。 */

/** 归一化正文后计算指纹；只用于比对，不落盘正文。 */
export function contentFingerprint(content) {
  const normalized = String(content ?? '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** v2.2：从条目的证据坐标里取"来源"（会话 + 回合），用于同源重写拦截。 */
function originOf(entry) {
  const evidence = Array.isArray(entry?.evidence) ? entry.evidence[0] : null;
  if (!evidence) return null;
  return {
    sessionId: String(evidence.sessionId ?? ''),
    turn: Number(evidence.turn) || 0,
    seqStart: Number(evidence.seqStart) || 0,
  };
}

/** 证据是否来自被删除内容自身的来源（同一会话同一回合 = 同源重写）。 */
function sameOrigin(origin, evidence) {
  if (!origin || !Array.isArray(evidence) || evidence.length === 0) return false;
  return evidence.some((item) => (
    String(item?.sessionId ?? '') === String(origin.sessionId ?? '')
    && Number(item?.turn) === Number(origin.turn)
  ));
}

/** 秘密信息检测失败。错误信息不包含被检测到的内容。 */
export class SecretDetectedError extends Error {
  constructor() {
    super('记忆内容疑似包含密码、令牌或密钥，已拒绝写入');
    this.name = 'SecretDetectedError';
    this.code = 'SECRET_DETECTED';
  }
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/i,
  /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=：]\s*['"]?[^\s'"]{6,}/i,
  /(?:密码|口令|密钥|令牌|秘钥)\s*(?:是|为|[:：=])\s*[^\s，。；,;]{4,}/,
];

/**
 * 检测并拒绝秘密信息。宁可误拒，也不让秘密进入长期记忆。
 * @param {string} text
 * @throws {SecretDetectedError}
 */
export function assertNoSecrets(text) {
  const value = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(value)) throw new SecretDetectedError();
  }
}

/** 从正文提取一句话概述。 */
export function deriveSummary(content) {
  const text = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const match = /^(.{1,100}?[。！？!?])/.exec(text);
  return oneLine(match ? match[1] : text, 80);
}

/** 固定 +08:00 的 ISO 时间，保证跨进程稳定。 */
export function formatIsoWithOffset(date, offsetMinutes = 480) {
  const value = date instanceof Date ? date : new Date(date);
  const shifted = new Date(value.getTime() + offsetMinutes * 60_000);
  const iso = shifted.toISOString().slice(0, 19);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${iso}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 渲染单条原始记忆块。正文每行缩进两个空格，避免与下一个条目冲突。 */
export function renderEntry(entry) {
  const meta = [
    `## ${entry.id}`,
    `- 创建: ${entry.createdAt}`,
    `- 标签: ${(entry.tags ?? []).join(', ')}`,
    `- 来源: ${entry.source ?? ''}`,
    `- 上下文: ${entry.context ?? ''}`,
    `- 概述: ${oneLine(entry.summary ?? '', 120)}`,
    `- 重要度: ${entry.importance ?? 1}`,
  ];
  if (entry.updatedAt && entry.updatedAt !== entry.createdAt) meta.push(`- 更新: ${entry.updatedAt}`);
  if (entry.observedAt) meta.push(`- 观察于: ${entry.observedAt}`);
  if (entry.category) meta.push(`- 分类: ${entry.category}`);
  if (entry.affect) meta.push(`- 情感分: ${entry.affect}`);
  if (entry.evidenceType && entry.evidenceType !== 'fact') meta.push(`- 证据类型: ${entry.evidenceType}`);
  if (entry.inferenceBasis) meta.push(`- 推断依据: ${oneLine(entry.inferenceBasis, 300)}`);
  if (Number.isInteger(entry.confidence) && entry.confidence !== 100) meta.push(`- 可信度: ${entry.confidence}`);
  if (entry.validity && entry.validity !== 'current') meta.push(`- 有效性: ${entry.validity}`);
  if (entry.validUntil) meta.push(`- 有效至: ${entry.validUntil}`);
  if (entry.validityReason) meta.push(`- 有效性原因: ${oneLine(entry.validityReason, 120)}`);
  if (entry.supersedes) meta.push(`- 替代: ${entry.supersedes}`);
  if (entry.supersededBy) meta.push(`- 被替代: ${entry.supersededBy}`);
  if (entry.related?.length) meta.push(`- 关联: ${entry.related.join(', ')}`);
  if (entry.sourceType) meta.push(`- 来源类型: ${oneLine(entry.sourceType, 40)}`);
  if (entry.curatorOp) meta.push(`- 策展操作: ${oneLine(entry.curatorOp, 40)}`);
  if (entry.mergedFrom?.length) meta.push(`- 合并自: ${entry.mergedFrom.join(', ')}`);
  if (entry.trace) meta.push(`- 溯源: ${oneLine(entry.trace, 240)}`);
  if (entry.quote) meta.push(`- 引文: ${oneLine(entry.quote, 400)}`);
  if (entry.quoteHash) meta.push(`- 引文哈希: ${entry.quoteHash}`);
  if (Array.isArray(entry.evidence) && entry.evidence.length > 0) {
    meta.push(`- 证据: ${JSON.stringify(entry.evidence)}`);
  }
  if (entry.status === 'deleted') {
    meta.push('- 状态: deleted', `- 删除于: ${entry.deletedAt ?? ''}`, `- 删除原因: ${oneLine(entry.deleteReason ?? '', 120)}`);
  }
  if (entry.archivedAt) {
    meta.push(`- 归档于: ${entry.archivedAt}`);
    if (entry.archiveReason) meta.push(`- 归档原因: ${oneLine(entry.archiveReason, 60)}`);
  }
  meta.push('- 正文:');
  const content = String(entry.content ?? '').replace(/\r\n?/g, '\n');
  for (const line of content.split('\n')) meta.push(`  ${line}`);
  return meta.join('\n');
}

function emptyEntry(id) {
  return {
    id,
    createdAt: '',
    updatedAt: '',
    tags: [],
    source: '',
    context: '',
    summary: '',
    importance: 1,
    content: '',
    status: 'active',
    deletedAt: '',
    deleteReason: '',
    archivedAt: '',
    archiveReason: '',
    trace: '',
    quote: '',
    quoteHash: '',
    sourceType: '',
    curatorOp: '',
    mergedFrom: [],
    evidence: [],
    // v2.1：分类 / 情感 / 推断可信度 / 生命周期
    category: '',
    affect: 0,
    evidenceType: 'fact',
    inferenceBasis: '',
    confidence: 100,
    validity: 'current',
    validityReason: '',
    validUntil: '',
    supersedes: '',
    supersededBy: '',
    related: [],
    observedAt: '',
  };
}

function parseEvidence(raw) {
  if (!raw) return [];
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('证据字段不是合法 JSON');
  }
  if (!Array.isArray(value)) throw new Error('证据字段必须是数组');
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('证据项必须是对象');
    const sessionId = oneLine(String(item.sessionId ?? item.session ?? ''), 120);
    const turn = Number.parseInt(String(item.turn ?? ''), 10);
    const seqStart = Number.parseInt(String(item.seqStart ?? item.seq ?? ''), 10);
    const seqEnd = Number.parseInt(String(item.seqEnd ?? item.seq ?? ''), 10);
    const quote = oneLine(String(item.quote ?? ''), 400);
    const quoteHash = String(item.quoteHash ?? (quote ? sha256(quote) : ''));
    if (!sessionId) throw new Error('证据缺少 sessionId');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('证据 turn 非法');
    if (!Number.isInteger(seqStart) || seqStart < 0) throw new Error('证据 seqStart 非法');
    if (!Number.isInteger(seqEnd) || seqEnd < seqStart) throw new Error('证据 seqEnd 非法');
    if (!quote) throw new Error('证据缺少引文');
    return { sessionId, turn, seqStart, seqEnd, quote, quoteHash };
  });
}

function parseEntryBlock(lines, id) {
  const entry = emptyEntry(id);
  let bodyLines = null;
  for (const line of lines) {
    if (bodyLines !== null && line.startsWith('  ')) {
      bodyLines.push(line.slice(2));
      continue;
    }
    if (line === '') {
      if (bodyLines !== null && bodyLines.length > 0) bodyLines.push('');
      continue;
    }
    const meta = /^- ([^:：]+)[:：]\s?(.*)$/.exec(line);
    if (!meta) continue;
    const key = meta[1].trim();
    const value = meta[2];
    switch (key) {
      case '创建': entry.createdAt = value.trim(); break;
      case '更新': entry.updatedAt = value.trim(); break;
      case '标签': entry.tags = normalizeTags(value); break;
      case '来源': entry.source = value.trim(); break;
      case '上下文': entry.context = value.trim(); break;
      case '概述': entry.summary = value.trim(); break;
      case '重要度': {
        const n = Number.parseInt(value, 10);
        entry.importance = Number.isInteger(n) ? Math.max(0, Math.min(3, n)) : 1;
        break;
      }
      case '正文': bodyLines = []; break;
      case '状态': entry.status = value.trim().toLowerCase() === 'deleted' ? 'deleted' : 'active'; break;
      case '删除于': entry.deletedAt = value.trim(); break;
      case '删除原因': entry.deleteReason = value.trim(); break;
      case '归档于': entry.archivedAt = value.trim(); break;
      case '归档原因': entry.archiveReason = value.trim(); break;
      case '溯源': entry.trace = value.trim(); break;
      case '引文': entry.quote = value.trim(); break;
      case '引文哈希': entry.quoteHash = value.trim(); break;
      case '来源类型': entry.sourceType = value.trim(); break;
      case '策展操作': entry.curatorOp = value.trim(); break;
      case '合并自': entry.mergedFrom = normalizeTags(value); break;
      case '证据': entry.evidence = parseEvidence(value.trim()); break;
      case '分类': entry.category = normalizeCategory(value); break;
      case '情感分': entry.affect = normalizeAffect(value); break;
      case '证据类型': entry.evidenceType = normalizeEvidenceType(value); break;
      case '推断依据': entry.inferenceBasis = value.trim(); break;
      case '可信度': entry.confidence = normalizeConfidence(value); break;
      case '有效性': entry.validity = normalizeValidity(value); break;
      case '有效性原因': entry.validityReason = value.trim(); break;
      case '有效至': entry.validUntil = value.trim(); break;
      case '替代': entry.supersedes = /^mem-[0-9a-f]{8}$/.test(value.trim()) ? value.trim() : ''; break;
      case '被替代': entry.supersededBy = /^mem-[0-9a-f]{8}$/.test(value.trim()) ? value.trim() : ''; break;
      case '关联': entry.related = normalizeTags(value).filter((id) => /^mem-[0-9a-f]{8}$/.test(id)); break;
      case '观察于': entry.observedAt = value.trim(); break;
      default: break;
    }
  }
  if (!entry.createdAt) throw new Error(`记忆 ${id} 缺少创建时间`);
  if (bodyLines === null) throw new Error(`记忆 ${id} 缺少正文`);
  entry.content = bodyLines.join('\n').replace(/\s+$/u, '');
  if (!entry.content) throw new Error(`记忆 ${id} 正文为空`);
  entry.importance = Number.isInteger(entry.importance) ? entry.importance : 1;
  if (!entry.updatedAt) entry.updatedAt = entry.createdAt;
  return entry;
}

/**
 * 逐块解析，坏块进入 errors，不影响其它块。
 * @param {string} text
 * @returns {{entries: Array<object>, errors: Array<{id:string,reason:string,index:number}>}}
 */
export function parseEntriesDetailed(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = ANY_HEADING_RE.exec(line);
    if (heading) {
      if (current) current.end = index;
      const id = ENTRY_HEADING_RE.exec(line)?.[1] ?? '';
      current = { id, start: index, end: lines.length, lines: [] };
      blocks.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }

  const entries = [];
  const errors = [];
  const seen = new Set();
  for (const block of blocks) {
    if (!block.id) {
      errors.push({ id: '', reason: '记忆标题不是合法的 mem-xxxxxxxx', index: block.start + 1 });
      continue;
    }
    if (seen.has(block.id)) {
      errors.push({ id: block.id, reason: '记忆 ID 重复', index: block.start + 1 });
      continue;
    }
    try {
      const entry = parseEntryBlock(block.lines, block.id);
      seen.add(block.id);
      entries.push(entry);
    } catch (error) {
      errors.push({ id: block.id, reason: String(error?.message ?? error), index: block.start + 1 });
    }
  }
  return { entries, errors };
}

/** 严格解析：遇到坏块直接报错，供需要完整性的调用方使用。 */
export function parseEntries(text) {
  const { entries, errors } = parseEntriesDetailed(text);
  if (errors.length > 0) {
    const first = errors[0];
    throw new Error(`${first.reason}（第 ${first.index} 行${first.id ? `，${first.id}` : ''}）`);
  }
  return entries;
}

/** 按创建时间升序、ID 升序稳定排序。 */
export function compareEntriesAsc(a, b) {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function rawDocument(entries) {
  const blocks = entries.map(renderEntry).join('\n\n');
  return `${RAW_HEADER}\n${blocks ? `\n${blocks}\n` : ''}`;
}

function archiveDocument(entries) {
  const blocks = entries.map(renderEntry).join('\n\n');
  return `${ARCHIVE_HEADER}\n${blocks ? `\n${blocks}\n` : ''}`;
}

const isActiveEntry = (entry) => entry.status !== 'deleted';
const isDeletedEntry = (entry) => entry.status === 'deleted';

function summaryDocument(text) {
  const body = String(text ?? '').trim();
  return `${SUMMARY_HEADER}\n${body ? `\n${body}\n` : ''}`;
}

function stripHeader(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => !line.startsWith('<!-- feiyu-summary v1'))
    .join('\n')
    .trim();
}

function parseJsonLines(text) {
  const out = [];
  const errors = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      errors.push(line);
    }
  }
  return { records: out, errors };
}

/**
 * 基于文件的记忆库。
 */
export class MemoryStore {
  /**
   * @param {{
   *   memoryDir: string,
   *   globalMemoryDir?: string,
   *   maxActiveMemories?: number,
   *   rawArchiveMaxBytes?: number,
   *   keepSummaryVersions?: number,
   *   maxContentBytes?: number,
   *   utcOffsetMinutes?: number,
   *   now?: () => Date,
   *   idFactory?: () => string,
   *   logger?: {warn?: Function, info?: Function},
   * }} options
   */
  constructor(options) {
    if (!options?.memoryDir) throw new TypeError('MemoryStore: memoryDir 必填');
    this.memoryDir = path.resolve(options.memoryDir);
    this.globalMemoryDir = options.globalMemoryDir ? path.resolve(options.globalMemoryDir) : '';
    this.maxActiveMemories = options.maxActiveMemories ?? 200;
    this.rawArchiveMaxBytes = options.rawArchiveMaxBytes ?? 300000;
    this.keepSummaryVersions = options.keepSummaryVersions ?? 30;
    this.maxContentBytes = options.maxContentBytes ?? 36000;
    this.utcOffsetMinutes = options.utcOffsetMinutes ?? 480;
    this.now = options.now ?? (() => new Date());
    // v2.0：有效命中统计与活跃度。没有注入 usage 时退化为「最后更新时间」排序。
    this.usage = options.usage ?? null;
    // observe：命中只统计、只展示，不参与自动归档；等真实对话验证后再切 enforce。
    this.hitStatsMode = options.hitStatsMode === 'enforce' ? 'enforce' : 'observe';
    this.usageHalfLifeDays = Math.max(0.5, Number(options.usageHalfLifeDays) || 30);
    this.activityGraceHours = Math.max(0, Number(options.activityGraceHours ?? 24));
    this.idFactory = options.idFactory ?? (() => `mem-${randomBytes(4).toString('hex')}`);
    this.logger = options.logger;

    this.rawFile = path.join(this.memoryDir, 'raw_memories.md');
    this.summaryFile = path.join(this.memoryDir, 'memory_summary.md');
    this.stateFile = path.join(this.memoryDir, 'state.json');
    this.stateBackupFile = path.join(this.memoryDir, 'state.json.bak');
    this.journalFile = path.join(this.memoryDir, 'journal.jsonl');
    this.archiveDir = path.join(this.memoryDir, 'archive');
    this.archiveFile = path.join(this.archiveDir, 'raw_memories.md');
    this.historyDir = path.join(this.memoryDir, 'summary_history');
    this.summaryIndexFile = path.join(this.historyDir, 'index.json');
    this.revisionsFile = path.join(this.memoryDir, 'revisions.jsonl');
    this.tombstonesFile = path.join(this.memoryDir, 'tombstones.jsonl');
    this.corruptDir = path.join(this.memoryDir, 'corrupt');
    this.diagnosticsFile = path.join(this.memoryDir, 'parse-diagnostics.json');
    this.longTermLockFile = path.join(this.memoryDir, 'longterm.lock');
    this._longTermDepth = 0;
    // 锁重入标记：只对「同一条异步调用链」生效，避免同实例并发任务绕过锁。
    this._lockContext = new AsyncLocalStorage();
    this._lockToken = Symbol('feiyu-longterm-lock');
    this.globalSummaryFile = this.globalMemoryDir ? path.join(this.globalMemoryDir, 'memory_summary.md') : '';

    this._queue = Promise.resolve();
    this._tempCounter = 0;
    this._initialized = false;
    this._state = null;
    this._tombstones = new Map();
    this.parseErrors = { raw: [], archive: [] };
    this.stateRecovery = null;
    this._lastParseIssueHash = '';
    this._lastParseIssue = null;
    // v2.2：近似相似度提供者（默认 null = 内置 bigram 指纹）；后续可塞入 Embedding 实现。
    this.similarity = null;
    this.forgetSimilarityThreshold = 0.55;
  }

  /** 初始化空目录与空文件。可重复调用。 */
  async init() {
    await fs.mkdir(this.memoryDir, { recursive: true });
    await fs.mkdir(this.archiveDir, { recursive: true });
    await fs.mkdir(this.historyDir, { recursive: true });
    await this._ensureFile(this.rawFile, `${RAW_HEADER}\n`);
    await this._ensureFile(this.archiveFile, `${ARCHIVE_HEADER}\n`);
    await this._ensureFile(this.summaryFile, `${SUMMARY_HEADER}\n`);
    await this._ensureFile(this.journalFile, '');
    await this._ensureFile(this.revisionsFile, '');
    await this._ensureFile(this.tombstonesFile, '');
    if (this.globalSummaryFile) {
      await fs.mkdir(this.globalMemoryDir, { recursive: true });
      await this._ensureFile(this.globalSummaryFile, `${SUMMARY_HEADER}\n`);
    }
    this._state = await this._readState();
    await this._loadTombstones();
    await this._reconcile();
    await this._repairDuplicates();
    this.summaryIndexState = await this.summaryIndexReport().catch((error) => ({
      ok: false,
      error: String(error?.message ?? error),
      files: [],
      entries: {},
      missing: [],
      extra: [],
      mismatched: [],
    }));
    if (!this.summaryIndexState.ok) {
      this.logger?.warn?.('[dsh-memory-feiyu] summary_history 索引与版本文件不一致；编辑/回滚/新增长期记忆写入已暂停，请先运行 repair-summary-index');
    }
    this._initialized = true;
    return this;
  }

  async _ensureFile(file, fallback) {
    try {
      const stat = await fs.stat(file);
      if (stat.isFile()) return;
      await fs.writeFile(file, fallback, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await fs.writeFile(file, fallback, 'utf8');
    }
  }

  _exclusive(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  /**
   * 长期记忆写入的跨进程互斥。
   *
   * Curator、Dreaming、设置页都会改长期记忆；它们是"读-改-写"，只靠 expectedHash
   * 只能发现冲突、不能避免交错。这里用 memoryDir 下的 longterm.lock 串行化，
   * 锁内有重入计数（同一实例内部嵌套调用不会自己锁死），超过 10 分钟的锁视为残留。
   *
   * @param {() => Promise<any>} fn
   * @param {{op?:string, timeoutMs?:number}} [options]
   */
  async withLongTermLock(fn, options = {}) {
    // 只有同一异步调用链（例如 withLongTermLock → writeSummary）才算重入。
    // 进程级深度计数会让同实例的并发任务误以为"自己已持锁"而直接执行，造成交错写。
    if (this._lockContext.getStore() === this._lockToken) return fn();
    const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 30000));
    const start = Date.now();
    let handle = null;
    while (handle === null) {
      try {
        handle = await fs.open(this.longTermLockFile, 'wx');
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString(), op: String(options.op ?? '') }), 'utf8');
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const stat = await fs.stat(this.longTermLockFile);
          if (Date.now() - stat.mtimeMs > 10 * 60_000) {
            await fs.rm(this.longTermLockFile, { force: true });
            continue;
          }
        } catch {
          // 锁刚被释放，立刻重试。
        }
        if (timeoutMs === 0 || Date.now() - start >= timeoutMs) {
          const failure = new Error('长期记忆正在被另一个写入者更新，请稍后重试');
          failure.code = 'LONGTERM_LOCK_TIMEOUT';
          throw failure;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 50));
      }
    }
    this._longTermDepth += 1;
    try {
      return await this._lockContext.run(this._lockToken, fn);
    } finally {
      this._longTermDepth -= 1;
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响锁释放。
      }
      await fs.rm(this.longTermLockFile, { force: true }).catch(() => {});
    }
  }

  async _atomicWrite(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++this._tempCounter}.tmp`);
    const handle = await fs.open(tmp, 'w');
    try {
      await handle.writeFile(data, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(tmp, file);
    } catch {
      await fs.copyFile(tmp, file);
      await fs.rm(tmp, { force: true });
    }
  }

  async _readState() {
    let text = '';
    try {
      text = await fs.readFile(this.stateFile, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return { ...DEFAULT_STATE, tombstones: [] };
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('state.json 不是对象');
      return {
        ...DEFAULT_STATE,
        ...parsed,
        version: 2,
        tombstones: Array.isArray(parsed.tombstones) ? parsed.tombstones : [],
      };
    } catch (error) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const corruptFile = path.join(this.memoryDir, `state.corrupt-${stamp}.json`);
      try {
        await fs.copyFile(this.stateFile, corruptFile);
      } catch {
        // 保留失败不阻塞恢复。
      }
      let fallback = null;
      let source = 'defaults';
      try {
        const backup = JSON.parse(await fs.readFile(this.stateBackupFile, 'utf8'));
        if (backup && typeof backup === 'object' && !Array.isArray(backup)) {
          fallback = backup;
          source = 'state.json.bak';
        }
      } catch {
        // 没有可用备份时走磁盘对账。
      }
      this.stateRecovery = {
        at: new Date().toISOString(),
        reason: String(error?.message ?? error),
        corruptFile,
        source,
      };
      this.logger?.warn?.(`[dsh-memory-feiyu] state.json 损坏，已隔离到 ${corruptFile}，从 ${source} 恢复`);
      return {
        ...DEFAULT_STATE,
        ...(fallback ?? {}),
        summaryMode: fallback?.summaryMode === 'auto' || fallback?.summaryMode === 'manual' ? fallback.summaryMode : 'manual',
        tombstones: Array.isArray(fallback?.tombstones) ? fallback.tombstones : [],
      };
    }
  }

  async _writeState(patch = {}) {
    this._state = { ...(this._state ?? DEFAULT_STATE), ...patch, version: 2 };
    const text = `${JSON.stringify(this._state, null, 2)}\n`;
    await this._atomicWrite(this.stateFile, text);
    try {
      await fs.writeFile(this.stateBackupFile, text, 'utf8');
    } catch {
      // 备份写失败不阻塞主状态。
    }
  }

  async _appendTombstone(entry, op = 'delete') {
    const record = op === 'restore'
      ? { op, id: entry.id, at: formatIsoWithOffset(this.now(), this.utcOffsetMinutes) }
      : {
        op,
        id: entry.id,
        hash: contentFingerprint(entry.content),
        at: entry.deletedAt || formatIsoWithOffset(this.now(), this.utcOffsetMinutes),
        // v2.2：记录来源坐标与近似指纹（只存哈希后的 bigram，不存原文），
        // 用于"同源重写"拦截与"用户后来重新表达"的放行判断。
        ...(entry.evidence?.[0] ? { origin: originOf(entry) } : {}),
        bg: bigramSketch(entry.content),
      };
    await fs.appendFile(this.tombstonesFile, `${JSON.stringify(record)}\n`, 'utf8');
    if (op === 'restore') this._tombstones.delete(entry.id);
    else this._tombstones.set(entry.id, record);
    await this._writeState({ tombstones: [...this._tombstones.values()] });
  }

  async _removeTombstone(id) {
    await fs.appendFile(this.tombstonesFile, `${JSON.stringify({ op: 'restore', id, at: formatIsoWithOffset(this.now(), this.utcOffsetMinutes) })}\n`, 'utf8');
    this._tombstones.delete(id);
    await this._writeState({ tombstones: [...this._tombstones.values()] });
  }

  async _loadTombstones() {
    this._tombstones = new Map();
    try {
      const text = await fs.readFile(this.tombstonesFile, 'utf8');
      for (const record of parseJsonLines(text).records) {
        if (!record || typeof record.id !== 'string') continue;
        if (record.op === 'restore') this._tombstones.delete(record.id);
        else if (record.op === 'delete' || record.op === 'tombstone') {
          this._tombstones.set(record.id, {
            id: record.id,
            hash: String(record.hash ?? ''),
            at: String(record.at ?? ''),
            ...(record.origin ? { origin: record.origin } : {}),
            ...(Array.isArray(record.bg) ? { bg: record.bg } : {}),
          });
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    // 兼容旧版：state.tombstones 里可能有尚未落到新日志的记录。
    for (const item of Array.isArray(this._state?.tombstones) ? this._state.tombstones : []) {
      if (!item?.id || this._tombstones.has(item.id)) continue;
      this._tombstones.set(item.id, { id: item.id, hash: String(item.hash ?? ''), at: String(item.at ?? '') });
    }
  }

  async _reconcile() {
    const changed = [];
    const raw = await this.listRaw();
    const archived = await this.listArchived();
    const deleted = [...raw, ...archived].filter(isDeletedEntry);
    for (const entry of deleted) {
      if (!this._tombstones.has(entry.id)) {
        this._tombstones.set(entry.id, {
          id: entry.id,
          hash: contentFingerprint(entry.content),
          at: entry.deletedAt || '',
          ...(entry.evidence?.[0] ? { origin: originOf(entry) } : {}),
          bg: bigramSketch(entry.content),
        });
        changed.push(`tombstone:${entry.id}`);
      }
    }
    const activeIds = new Set([...raw, ...archived].filter(isActiveEntry).map((entry) => entry.id));
    for (const id of [...this._tombstones.keys()]) {
      if (activeIds.has(id)) this._tombstones.delete(id);
    }

    const versions = await this.listSummaryVersions();
    const maxVersion = versions.reduce((max, name) => {
      const match = SUMMARY_VERSION_RE.exec(name);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0);
    const summaryVersion = Math.max(Number(this._state?.summaryVersion) || 0, maxVersion);
    let revisionSeq = Number(this._state?.revisionSeq) || 0;
    for (const record of parseJsonLines(await this._readText(this.revisionsFile)).records) {
      if (Number.isInteger(record?.seq)) revisionSeq = Math.max(revisionSeq, record.seq);
      const match = /^rev-(\d+)$/.exec(String(record?.rev ?? ''));
      if (match) revisionSeq = Math.max(revisionSeq, Number(match[1]));
    }
    const patch = {};
    if (summaryVersion !== this._state?.summaryVersion) patch.summaryVersion = summaryVersion;
    if (revisionSeq !== this._state?.revisionSeq) patch.revisionSeq = revisionSeq;
    if (this._state?.summaryMode !== 'auto' && this._state?.summaryMode !== 'manual') patch.summaryMode = 'manual';
    if (this.stateRecovery) patch.tombstones = [...this._tombstones.values()];
    if (changed.length > 0) patch.tombstones = [...this._tombstones.values()];
    if (Object.keys(patch).length > 0) await this._writeState(patch);
  }

  /**
   * 修复「同一条记忆同时出现在 raw 和 archive」的残留。
   * 以 raw 为准；有坏块时不改写，避免把坏数据覆盖掉。
   */
  async _repairDuplicates() {
    if (this.parseErrors.raw.length > 0 || this.parseErrors.archive.length > 0) return;
    try {
      const raw = await this.listRaw();
      const rawIds = new Set(raw.map((entry) => entry.id));
      if (rawIds.size === 0) return;
      const archived = await this.listArchived();
      const duplicated = archived.filter((entry) => rawIds.has(entry.id));
      if (duplicated.length === 0) return;
      await this._atomicWrite(this.archiveFile, archiveDocument(archived.filter((entry) => !rawIds.has(entry.id))));
      for (const entry of duplicated) await this.journal({ op: 'repair-duplicate', id: entry.id });
    } catch {
      // 修复失败不阻塞启动。
    }
  }

  async _readText(file) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return '';
      throw error;
    }
  }

  /** 追加 journal；不记录正文，避免秘密二次落盘。 */
  async journal(event) {
    const record = { ts: new Date().toISOString(), ...event };
    await fs.appendFile(this.journalFile, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async _readParsed(file, kind) {
    const text = await this._readText(file);
    const result = parseEntriesDetailed(text);
    this.parseErrors[kind] = result.errors;
    if (result.errors.length > 0) await this._recordParseIssue(kind, file, text, result.errors);
    return result.entries;
  }

  async _recordParseIssue(kind, file, text, errors) {
    const hash = sha256(text);
    if (this._lastParseIssueHash === hash && this._lastParseIssue === kind) return;
    this._lastParseIssueHash = hash;
    this._lastParseIssue = kind;
    try {
      await fs.mkdir(this.corruptDir, { recursive: true });
      const quarantine = path.join(this.corruptDir, `${kind}-${hash.slice(0, 16)}.md`);
      try {
        await fs.access(quarantine);
      } catch {
        await fs.writeFile(quarantine, text, 'utf8');
      }
      let diagnostics = {};
      try {
        diagnostics = JSON.parse(await fs.readFile(this.diagnosticsFile, 'utf8'));
      } catch {
        diagnostics = {};
      }
      diagnostics.version = 1;
      diagnostics.updatedAt = new Date().toISOString();
      diagnostics.files = diagnostics.files ?? {};
      diagnostics.files[kind] = {
        file: path.basename(file),
        hash,
        quarantine: path.basename(quarantine),
        errors: errors.map((item) => ({ id: item.id, reason: item.reason, line: item.index })),
      };
      await this._atomicWrite(this.diagnosticsFile, `${JSON.stringify(diagnostics, null, 2)}\n`);
      await this.journal({ op: 'parse-error', file: kind, count: errors.length, hash: hash.slice(0, 16) });
      this.logger?.warn?.(`[dsh-memory-feiyu] ${kind} 有 ${errors.length} 条损坏记录，已隔离；写操作会拒绝以避免覆盖`);
    } catch {
      // 诊断写失败不应让读取失败。
    }
  }

  _assertWritable() {
    const total = this.parseErrors.raw.length + this.parseErrors.archive.length;
    if (total > 0) {
      const error = new Error(`记忆文件有 ${total} 条损坏记录，已拒绝覆盖原文件；请先修复或移走损坏块。诊断见 parse-diagnostics.json`);
      error.code = 'MEMORY_CORRUPT';
      error.parseErrors = this.parseErrors;
      throw error;
    }
  }

  /** 读取 raw 文件中的全部条目（含软删除）。 */
  async listRaw() {
    return this._readParsed(this.rawFile, 'raw');
  }

  /** 读取活动记忆；软删除的条目不会出现在这里。 */
  async listActive() {
    return (await this.listRaw()).filter(isActiveEntry);
  }

  /** 读取已软删除的条目，供设置页查看和恢复。 */
  async listDeleted() {
    const raw = (await this.listRaw()).filter(isDeletedEntry);
    const archived = (await this.listArchived()).filter(isDeletedEntry);
    return [...raw, ...archived];
  }

  /** 读取归档记忆。 */
  async listArchived() {
    return this._readParsed(this.archiveFile, 'archive');
  }

  /** 读取全部记忆；默认含归档、不含软删除。 */
  async listAll(includeArchived = true, includeDeleted = false) {
    const raw = await this.listRaw();
    const entries = includeDeleted ? raw : raw.filter(isActiveEntry);
    if (!includeArchived) return entries;
    const archived = await this.listArchived();
    return [...entries, ...archived.filter((entry) => includeDeleted || isActiveEntry(entry))];
  }

  /** 按 ID 读取完整原始记录；软删除的条目也能读到，供恢复使用。 */
  async get(id, includeArchived = true) {
    const needle = String(id ?? '').trim();
    if (!needle) return undefined;
    const all = await this.listAll(includeArchived, true);
    return all.find((entry) => entry.id === needle);
  }

  /** 检索原始记忆。v2.0 默认不包含冷库（archive）；需要时显式传 includeArchived。 */
  async search(query, options = {}) {
    const includeArchived = options.includeArchived === true;
    const entries = await this.listAll(includeArchived, options.includeDeleted === true);
    return searchMemories(entries, { ...options, query });
  }

  /** 只在冷库（archive）里检索；默认不含软删除条目。 */
  async searchArchive(query, options = {}) {
    const archived = await this.listArchived();
    const entries = options.includeDeleted === true ? archived : archived.filter(isActiveEntry);
    return searchMemories(entries, { ...options, query });
  }

  /**
   * 按需回忆：短期记忆 + 冷库联合检索，结果带 layer 标记。
   * 只读，绝不移动条目；回忆不等于恢复。
   * @param {string} query
   * @param {{id?:string, tags?:string|string[], limit?:number, scope?:'active'|'archive'|'all'}} options
   */
  async recall(query, options = {}) {
    const scope = options.scope === 'archive' || options.scope === 'active' ? options.scope : 'all';
    const limit = Math.max(1, Math.min(50, Number.parseInt(String(options.limit ?? 10), 10) || 10));
    const active = scope === 'archive' ? [] : (await this.listActive()).map((entry) => ({ ...entry, layer: 'active' }));
    const archived = scope === 'active' ? [] : (await this.listArchived()).filter(isActiveEntry).map((entry) => ({ ...entry, layer: 'archive' }));
    const merged = [...active, ...archived];
    if (options.id) {
      const exact = merged.filter((entry) => entry.id === String(options.id).trim());
      return exact.map((entry) => ({ ...entry, score: 100000 })).slice(0, limit);
    }
    if (!String(query ?? '').trim() && !options.tags) return [];
    const byId = new Map(merged.map((entry) => [entry.id, entry]));
    const found = searchMemories(merged, { ...options, query, limit: Math.min(50, limit * 3) });
    return found
      .map((entry) => ({ ...byId.get(entry.id), score: entry.score }))
      .slice(0, limit);
  }

  /** 当前墓碑列表（不含正文）。 */
  tombstones() {
    return [...this._tombstones.values()];
  }

  /** 兼容旧接口。 */
  _tombstonesList() {
    return this.tombstones();
  }

  _findTombstoneByHash(hash) {
    for (const item of this._tombstones.values()) {
      if (item.hash === hash) return item;
    }
    return undefined;
  }

  /* ------------------ v2.2：删除 / 遗忘作用域判定 ------------------ */
  // 目的：
  //  1) 已删除、已遗忘的内容不得被重新写入（含补偿任务用别的措辞重述）；
  //  2) 但用户后来自己重新表达的新事实，不能被永久禁止入库。
  // 判定顺序：同源重写 → 时间比较 → 放行/拦截。
  // 相似度实现可替换：设置 store.similarity = { kind, similarity(a,b) } 即可换成 Embedding。

  _similarity(a, b) {
    const provider = this.similarity;
    if (provider && typeof provider.similarity === 'function') {
      try {
        const value = Number(provider.similarity(String(a ?? ''), String(b ?? '')));
        if (Number.isFinite(value)) return Math.max(0, Math.min(1, value));
      } catch {
        // provider 抛错时退回内置 bigram。
      }
    }
    return sketchOverlap(bigramSketch(a), bigramSketch(b));
  }

  _sketchOverlap(content, record) {
    // 自定义相似度优先（有原文可比时），否则用哈希后的 bigram 指纹。
    if (this.similarity && typeof this.similarity.similarity === 'function' && record?.text) {
      return this._similarity(content, record.text);
    }
    if (Array.isArray(record?.bg) && record.bg.length > 0) {
      return sketchOverlap(bigramSketch(content), record.bg);
    }
    if (record?.text) return this._similarity(content, record.text);
    return 0;
  }

  /**
   * 删除/遗忘判定。
   *
   * 精确指纹：直接拦截（可被"更晚证据"放行）。
   * 近似指纹：只在能说明"这就是同一条事实"时才拦截——
   *   - 证据与被删内容同源（同会话同回合），或
   *   - 被删内容几乎原样出现在新正文里（包含关系），或
   *   - 新证据来自同一会话且不晚于删除时的回合。
   * 否则放行：模板化/相邻事实不能被误判成"复活已删除内容"。
   *
   * @param {{content:string, evidence?:Array, observedAt?:string}} input
   * @returns {{blocked:boolean, reinstated:boolean, reason:string, matchedId:string, layer:string}}
   */
  deletionVerdict(input = {}) {
    const content = String(input.content ?? '');
    const threshold = Number(this.forgetSimilarityThreshold ?? 0.55);
    const evidence = Array.isArray(input.evidence) ? input.evidence : [];
    const observed = Date.parse(String(input.observedAt ?? '')) || 0;

    const judge = (record, layer, matchKind, deletedText = '', strict = false) => {
      const at = Date.parse(String(record?.at ?? '')) || 0;
      const origin = record?.origin ?? null;
      if (observed > 0 && at > 0 && observed > at && !sameOrigin(origin, evidence)) {
        // 证据明显晚于删除/遗忘时间 → 视为用户后来重新表达，放行但留痕。
        return { blocked: false, reinstated: true, reason: 'newer-evidence', matchedId: record.id ?? '', layer };
      }
      if (matchKind === 'exact') {
        return sameOrigin(origin, evidence)
          ? { blocked: true, reinstated: false, reason: 'same-origin', matchedId: record.id ?? '', layer }
          : { blocked: true, reinstated: false, reason: 'deleted', matchedId: record.id ?? '', layer };
      }
      // 遗忘清单更严：明确要求忘掉的，近似命中就拦（除非有更晚证据）。
      if (strict) {
        return sameOrigin(origin, evidence)
          ? { blocked: true, reinstated: false, reason: 'same-origin', matchedId: record.id ?? '', layer }
          : { blocked: true, reinstated: false, reason: 'deleted-near', matchedId: record.id ?? '', layer };
      }
      // 墓碑近似：先看是否同源，再看是否"同一条事实"。
      if (sameOrigin(origin, evidence)) {
        return { blocked: true, reinstated: false, reason: 'same-origin', matchedId: record.id ?? '', layer };
      }
      const contains = deletedText.length >= 8 && content.includes(deletedText);
      const sameSessionOlder = Boolean(origin) && evidence.some((item) => (
        String(item?.sessionId ?? '') === String(origin.sessionId ?? '')
        && Number(item?.turn) > 0 && Number(item?.turn) <= Number(origin.turn)
      ));
      if (contains || sameSessionOlder) {
        return { blocked: true, reinstated: false, reason: 'deleted-near', matchedId: record.id ?? '', layer };
      }
      return { blocked: false, reinstated: false, reason: 'near-ignored', matchedId: record.id ?? '', layer };
    };

    // 1) 墓碑（短期记忆删除）
    const fingerprint = contentFingerprint(content);
    for (const record of this._tombstones.values()) {
      const exact = record?.hash === fingerprint;
      const near = !exact && this._sketchOverlap(content, record) >= threshold;
      if (!exact && !near) continue;
      const value = judge(record, exact ? 'tombstone-exact' : 'tombstone-near', exact ? 'exact' : 'near');
      if (value.blocked || value.reinstated) return value;
    }
    // 2) 长期遗忘清单
    for (const record of this.longTermForgotten()) {
      const text = String(record?.text ?? '');
      const exact = record?.hash && record.hash === forgottenFingerprint(content);
      const contains = text.length >= 8 && content.includes(text);
      const near = !exact && this._sketchOverlap(content, record) >= threshold;
      if (!exact && !contains && !near) continue;
      const value = judge(record, contains ? 'forgotten-exact' : 'forgotten-near', exact || contains ? 'exact' : 'near', text, true);
      if (value.blocked || value.reinstated) return value;
    }
    return { blocked: false, reinstated: false, reason: '', matchedId: '', layer: '' };
  }

  /** 供检索层使用：当前禁止出现的内容指纹集合。 */
  forbiddenSketches() {
    const output = [];
    for (const record of this._tombstones.values()) {
      if (Array.isArray(record?.bg) && record.bg.length > 0) output.push(record.bg);
    }
    for (const record of this.longTermForgotten()) {
      if (Array.isArray(record?.bg) && record.bg.length > 0) output.push(record.bg);
      else if (record?.text) output.push(bigramSketch(record.text));
    }
    return output;
  }

  _deletedFingerprints(entries) {
    const map = new Map();
    for (const entry of entries) {
      if (isDeletedEntry(entry)) map.set(contentFingerprint(entry.content), entry);
    }
    return map;
  }

  _assertEvidence(evidence) {
    if (evidence === undefined) return [];
    if (!Array.isArray(evidence)) throw new TypeError('evidence 必须是数组');
    return evidence.map((item) => {
      if (!item || typeof item !== 'object') throw new TypeError('evidence 项必须是对象');
      const sessionId = oneLine(String(item.sessionId ?? item.session ?? ''), 120);
      const turn = Number.parseInt(String(item.turn ?? ''), 10);
      const seqStart = Number.parseInt(String(item.seqStart ?? item.seq ?? ''), 10);
      const seqEnd = Number.parseInt(String(item.seqEnd ?? item.seq ?? ''), 10);
      const quote = oneLine(String(item.quote ?? ''), 400);
      if (!sessionId || !Number.isInteger(turn) || turn < 1 || !Number.isInteger(seqStart) || !Number.isInteger(seqEnd) || seqEnd < seqStart || !quote) {
        throw new TypeError('evidence 字段不完整');
      }
      assertNoSecrets(quote);
      return { sessionId, turn, seqStart, seqEnd, quote, quoteHash: sha256(quote) };
    });
  }

  /**
   * 新增一条原始记忆。
   * @param {{content:string, tags?:string|string[], summary?:string, source?:string, context?:string, importance?:number, createdAt?:string, trace?:string, quote?:string, evidence?:Array, sourceType?:string, curatorOp?:string, dedupe?:boolean}} input
   */
  async add(input) {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      const content = String(input?.content ?? '').trim();
      if (!content) throw new TypeError('记忆正文不能为空');
      if (byteLength(content) > this.maxContentBytes) {
        throw new Error(`记忆正文超过 ${this.maxContentBytes} 字节上限`);
      }
      const summary = oneLine(input.summary ? String(input.summary) : deriveSummary(content), 120);
      const tags = normalizeTags(input.tags);
      const source = oneLine(input.source ?? 'conversation', 120);
      const context = oneLine(input.context ?? '', 200);
      const trace = oneLine(String(input.trace ?? ''), 240);
      const quote = oneLine(String(input.quote ?? ''), 400);
      const evidence = this._assertEvidence(input.evidence);
      assertNoSecrets([content, summary, tags.join(','), source, context, trace, quote].join('\n'));
      const fingerprint = contentFingerprint(content);
      const existing = await this.listAll(true, true);
      const deletedMatch = existing.find((entry) => isDeletedEntry(entry) && contentFingerprint(entry.content) === fingerprint);
      // v2.2：删除/遗忘判定升级为"来源坐标 + 时间 + 近似指纹"三重判断。
      const verdict = this.deletionVerdict({
        content,
        evidence,
        observedAt: String(input.observedAt ?? ''),
      });
      if (verdict.blocked) {
        const blockedId = verdict.matchedId || deletedMatch?.id || '';
        const error = new Error(
          verdict.reason === 'same-origin'
            ? `这段内容来自已被删除的记忆 ${blockedId}，不允许按原来源重写`
            : `这条事实已被用户删除（${blockedId}）；如需重新启用，请用 memory_restore("${blockedId}")`,
        );
        error.code = verdict.reason === 'same-origin' ? 'TOMBSTONED_SOURCE' : 'TOMBSTONED';
        error.memoryId = blockedId;
        throw error;
      }
      if (verdict.reinstated) {
        this._pendingReinstatement = { from: verdict.matchedId, layer: verdict.layer, at: formatIsoWithOffset(this.now(), this.utcOffsetMinutes) };
      } else if (deletedMatch) {
        // 兼容：软删除条目尚未落到墓碑日志时，仍按删除处理。
        const error = new Error(`这条事实已被用户删除（${deletedMatch.id}）；如需重新启用，请用 memory_restore("${deletedMatch.id}")`);
        error.code = 'TOMBSTONED';
        error.memoryId = deletedMatch.id;
        throw error;
      }
      if (input.dedupe) {
        const duplicate = existing.find((entry) => isActiveEntry(entry) && contentFingerprint(entry.content) === fingerprint);
        if (duplicate) {
          const error = new Error(`相同正文的记忆已存在（${duplicate.id}），未重复创建`);
          error.code = 'DUPLICATE_MEMORY';
          error.memoryId = duplicate.id;
          throw error;
        }
      }

      const ids = new Set(existing.map((entry) => entry.id));
      let id = '';
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const candidate = this.idFactory();
        if (!ENTRY_ID_RE.test(candidate)) throw new Error('idFactory 必须生成 mem-xxxxxxxx 格式的 ID');
        if (!ids.has(candidate)) { id = candidate; break; }
      }
      if (!id) throw new Error('无法生成唯一记忆 ID');

      const createdAt = input.createdAt ? String(input.createdAt) : formatIsoWithOffset(this.now(), this.utcOffsetMinutes);
      const quoteHash = quote ? sha256(quote) : '';
      const category = normalizeCategory(input.category);
      const evidenceType = normalizeEvidenceType(input.evidenceType);
      const inferenceBasis = oneLine(String(input.inferenceBasis ?? ''), 300);
      if (inferenceBasis) assertNoSecrets(inferenceBasis);
      if (evidenceType === 'inference' && !inferenceBasis) {
        throw new TypeError('推断类记忆必须提供 inferenceBasis（推断依据）');
      }
      const related = (Array.isArray(input.related) ? input.related : [])
        .map((value) => String(value).trim())
        .filter((value) => ENTRY_ID_RE.test(value));
      const supersedes = ENTRY_ID_RE.test(String(input.supersedes ?? '')) ? String(input.supersedes) : '';
      const validity = VALIDITY_VALUES.includes(String(input.validity ?? '')) ? String(input.validity) : 'current';
      const entry = {
        id,
        createdAt,
        updatedAt: createdAt,
        tags,
        source,
        context,
        summary,
        importance: Math.max(0, Math.min(3, Number.parseInt(String(input.importance ?? 1), 10) || 0)),
        content,
        status: 'active',
        deletedAt: '',
        deleteReason: '',
        trace,
        quote,
        quoteHash,
        sourceType: oneLine(String(input.sourceType ?? 'manual'), 40),
        curatorOp: oneLine(String(input.curatorOp ?? ''), 40),
        mergedFrom: Array.isArray(input.mergedFrom) ? normalizeTags(input.mergedFrom).filter((id) => ENTRY_ID_RE.test(id)) : [],
        evidence,
        category,
        affect: normalizeAffect(input.affect),
        evidenceType,
        inferenceBasis,
        confidence: normalizeConfidence(input.confidence),
        validity,
        validityReason: oneLine(String(input.validityReason ?? ''), 120),
        validUntil: String(input.validUntil ?? '').trim(),
        supersedes,
        supersededBy: '',
        related: [...new Set(related)],
        observedAt: String(input.observedAt ?? '').trim() || createdAt,
      };

      const currentText = await this._readText(this.rawFile);
      const base = currentText.trimEnd();
      const next = `${base || RAW_HEADER}\n\n${renderEntry(entry)}\n`;
      await this._atomicWrite(this.rawFile, next);
      await this._writeState({ totalAdded: (this._state?.totalAdded ?? 0) + 1 });
      await this.journal({ op: 'add', id, tagCount: tags.length, bytes: byteLength(content), sourceType: entry.sourceType });
      if (this._pendingReinstatement) {
        // 放行"用户后来重新表达"的新事实，但在日志里留痕，便于审计。
        await this.journal({ op: 'tombstone-superseded', id, from: this._pendingReinstatement.from, layer: this._pendingReinstatement.layer });
        this._pendingReinstatement = null;
      }
      if (this.usage) await this.usage.recordContentUpdate(id, createdAt);
      await this._enforceLimits();
      return entry;
    });
  }

  /**
   * 活动条数或活动文件超限时，把「最不活跃」的 active 条目移入 archive。
   *
   * v2.0：排序依据是「最后一次有效引用 / 实质性内容更新时间」的衰减，引用频率与
   * 重要度只作辅助；最近活跃过的条目和重要度 3 的记忆受保护窗口保护。
   * 软删除条目仍保留在 raw，不计入 active 容量。
   */
  async _enforceLimits(limitOptions = {}) {
    this._assertWritable();
    const entries = await this.listRaw();
    const alive = entries.filter(isActiveEntry);
    const removedIds = new Set();
    const selected = [];
    const isOver = () => alive.length > this.maxActiveMemories
      || byteLength(rawDocument(entries.filter((entry) => !removedIds.has(entry.id)))) > this.rawArchiveMaxBytes;
    if (!isOver()) return { archived: 0, reason: '' };

    let guard = 0;
    while (isOver() && alive.length > 0 && guard < 1000) {
      guard += 1;
      const count = Math.max(1, alive.length - this.maxActiveMemories);
      // 命中统计默认只用于观察：observe 模式下归档只看内容更新时间，
      // 不把命中次数带进淘汰决策；等真实对话验证过转述漏计/ID 误计再切 enforce。
      const usageForRanking = this.hitStatsMode === 'enforce' ? this.usage : null;
      const picked = selectArchiveCandidates(alive, usageForRanking, {
        now: this.now(),
        halfLifeDays: this.usageHalfLifeDays,
        graceHours: this.activityGraceHours,
        count,
        keepNewest: 1,
        protectIds: limitOptions.protectIds ?? [],
      });
      if (picked.length === 0) break;
      for (const item of picked) {
        if (removedIds.has(item.id)) continue;
        removedIds.add(item.id);
        selected.push(item);
        const index = alive.findIndex((entry) => entry.id === item.id);
        if (index >= 0) alive.splice(index, 1);
      }
    }
    if (selected.length === 0) return { archived: 0, reason: '' };
    const reason = alive.length > this.maxActiveMemories ? 'capacity' : 'bytes';
    await this._moveToArchive(selected, reason);
    return { archived: selected.length, reason, ids: selected.map((entry) => entry.id) };
  }

  /** 把 raw 里的若干条目搬进 archive，并记录归档时间/原因与命中状态。 */
  async _moveToArchive(list, reason) {
    if (!Array.isArray(list) || list.length === 0) return { moved: 0 };
    const stamp = formatIsoWithOffset(this.now(), this.utcOffsetMinutes);
    const ids = new Set(list.map((entry) => entry.id));
    const rawEntries = await this.listRaw();
    const kept = rawEntries.filter((entry) => !ids.has(entry.id));
    const moved = list.map((entry) => ({ ...entry, archivedAt: stamp, archiveReason: reason }));
    const archiveText = await this._readText(this.archiveFile);
    const base = archiveText.trimEnd() || ARCHIVE_HEADER;
    await this._atomicWrite(this.archiveFile, `${base}\n\n${moved.map(renderEntry).join('\n\n')}\n`);
    await this._atomicWrite(this.rawFile, rawDocument(kept));
    for (const entry of moved) {
      await this.journal({ op: 'archive', id: entry.id, reason });
      if (this.usage) await this.usage.noteArchive(entry.id, stamp);
    }
    return { moved: moved.length, ids: moved.map((entry) => entry.id) };
  }

  /**
   * 手动把一条活动记忆搬进冷库（UI / 工具用）。
   * 冷库不参与日常注入、默认搜索和自动整理；可随时 restore。
   */
  async archiveActive(id, reason = 'manual') {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      const needle = String(id ?? '').trim();
      if (!ENTRY_ID_RE.test(needle)) throw new TypeError('记忆 ID 必须是 mem-xxxxxxxx 格式');
      const rawEntries = await this.listRaw();
      const target = rawEntries.find((entry) => entry.id === needle);
      if (!target) {
        const inArchive = (await this.listArchived()).some((entry) => entry.id === needle);
        throw new Error(inArchive ? `记忆 ${needle} 已经在冷库里` : `没有找到记忆 ${needle}`);
      }
      if (target.status === 'deleted') throw new Error(`记忆 ${needle} 已被删除，不能归档`);
      const result = await this._moveToArchive([target], String(reason ?? 'manual').slice(0, 60));
      return { archived: result.moved === 1, id: needle, at: target.archivedAt };
    });
  }

  /** 冷库概况，供设置页与状态工具展示。 */
  async archiveSummary() {
    const archived = await this.listArchived();
    const active = archived.filter(isActiveEntry);
    const deleted = archived.filter(isDeletedEntry);
    const times = active.map((entry) => entry.archivedAt).filter(Boolean).sort();
    return {
      total: archived.length,
      active: active.length,
      deleted: deleted.length,
      bytes: byteLength(await this._readText(this.archiveFile)),
      newestArchivedAt: times.at(-1) ?? '',
      oldestArchivedAt: times[0] ?? '',
    };
  }

  /**
   * 校验一条记忆的引文指纹，判断引文是否被改写。
   * @returns {'verified'|'missing-quote'|'missing-hash'|'mismatch'}
   */
  static verifyQuote(entry) {
    if (!entry?.quote) return 'missing-quote';
    if (!entry?.quoteHash) return 'missing-hash';
    const actual = sha256(String(entry.quote));
    return actual === entry.quoteHash ? 'verified' : 'mismatch';
  }

  async _nextRevisionSeq() {
    const next = (Number(this._state?.revisionSeq) || 0) + 1;
    await this._writeState({ revisionSeq: next });
    return next;
  }

  /** 追加一条修改前快照；使用稳定 rev 标识，不再依赖数组序号。 */
  async _appendRevision(record) {
    const seq = await this._nextRevisionSeq();
    const rev = `rev-${String(seq).padStart(6, '0')}`;
    const payload = { ...record, rev, seq };
    await fs.appendFile(this.revisionsFile, `${JSON.stringify(payload)}\n`, 'utf8');
    const text = await this._readText(this.revisionsFile);
    const lines = text.split('\n').filter(Boolean);
    if (lines.length > 500) {
      await this._atomicWrite(this.revisionsFile, `${lines.slice(-500).join('\n')}\n`);
    }
    return payload;
  }

  /**
   * 读取某条记忆的修改历史，返回修改前快照。
   * @param {string} id
   */
  async revisions(id) {
    const needle = String(id ?? '').trim();
    const text = await this._readText(this.revisionsFile);
    const list = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const record = JSON.parse(line);
        if (record?.id === needle && record?.previous) list.push(record);
      } catch {
        // 损坏的行跳过，不影响其它记录。
      }
    }
    return list.map((record, index) => ({
      ...record,
      rev: record.rev || `legacy-${String(index + 1).padStart(6, '0')}`,
    }));
  }

  /**
   * 修改一条活动记忆的正文、概述、标签或溯源；修改前自动留快照。
   * @param {string} id
   * @param {{content?:string, summary?:string, tags?:string|string[], trace?:string, quote?:string, evidence?:Array, sourceType?:string, curatorOp?:string, mergedFrom?:Array}} patch
   * @param {string} [reason]
   */
  async update(id, patch = {}, reason = '') {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      const needle = String(id ?? '').trim();
      if (!ENTRY_ID_RE.test(needle)) throw new TypeError('记忆 ID 必须是 mem-xxxxxxxx 格式');

      const rawEntries = await this.listRaw();
      const index = rawEntries.findIndex((entry) => entry.id === needle);
      if (index < 0) {
        const inArchive = (await this.listArchived()).some((entry) => entry.id === needle);
        throw new Error(inArchive ? `记忆 ${needle} 在归档区，暂不支持编辑` : `没有找到记忆 ${needle}`);
      }
      const current = rawEntries[index];
      if (current.status === 'deleted') throw new Error(`记忆 ${needle} 已被删除，请先 memory_restore 再编辑`);

      const next = { ...current };
      const changed = [];

      if (patch.content !== undefined) {
        const content = String(patch.content ?? '').trim();
        if (!content) throw new TypeError('正文不能为空');
        if (byteLength(content) > this.maxContentBytes) throw new Error(`记忆正文超过 ${this.maxContentBytes} 字节上限`);
        assertNoSecrets(content);
        if (content !== current.content) {
          const fingerprint = contentFingerprint(content);
          const blocked = this._findTombstoneByHash(fingerprint);
          const deleted = (await this.listAll(true, true)).find((entry) => isDeletedEntry(entry) && contentFingerprint(entry.content) === fingerprint);
          if (blocked || deleted) {
            const blockedId = blocked?.id ?? deleted?.id ?? '';
            const error = new Error(`这条事实已被删除（${blockedId}），不能把正文改成它`);
            error.code = 'TOMBSTONED';
            error.memoryId = blockedId;
            throw error;
          }
          next.content = content;
          changed.push('content');
        }
      }
      if (patch.summary !== undefined) {
        const summary = oneLine(String(patch.summary ?? ''), 120);
        assertNoSecrets(summary);
        if (summary !== current.summary) { next.summary = summary; changed.push('summary'); }
      }
      if (patch.tags !== undefined) {
        const tags = normalizeTags(patch.tags);
        assertNoSecrets(tags.join(','));
        if (tags.join('\u0000') !== current.tags.join('\u0000')) { next.tags = tags; changed.push('tags'); }
      }
      if (patch.trace !== undefined) {
        const trace = oneLine(String(patch.trace ?? ''), 240);
        assertNoSecrets(trace);
        if (trace !== (current.trace ?? '')) { next.trace = trace; changed.push('trace'); }
      }
      if (patch.quote !== undefined) {
        const quote = oneLine(String(patch.quote ?? ''), 400);
        if (quote) assertNoSecrets(quote);
        if (quote !== (current.quote ?? '')) {
          next.quote = quote;
          next.quoteHash = quote ? sha256(quote) : '';
          changed.push('quote');
        }
      }
      if (patch.evidence !== undefined) {
        const evidence = this._assertEvidence(patch.evidence);
        if (JSON.stringify(evidence) !== JSON.stringify(current.evidence ?? [])) {
          next.evidence = evidence;
          changed.push('evidence');
        }
      }
      if (patch.sourceType !== undefined) {
        const value = oneLine(String(patch.sourceType), 40);
        assertNoSecrets(value);
        if (value !== (current.sourceType ?? '')) { next.sourceType = value; changed.push('sourceType'); }
      }
      if (patch.curatorOp !== undefined) {
        const value = oneLine(String(patch.curatorOp), 40);
        if (value !== (current.curatorOp ?? '')) { next.curatorOp = value; changed.push('curatorOp'); }
      }
      if (patch.mergedFrom !== undefined) {
        const value = normalizeTags(patch.mergedFrom);
        if (value.join('\u0000') !== (current.mergedFrom ?? []).join('\u0000')) {
          next.mergedFrom = value;
          changed.push('mergedFrom');
        }
      }
      // v2.1：分类 / 情感 / 推断 / 生命周期字段
      if (patch.category !== undefined) {
        const value = normalizeCategory(patch.category);
        if (value !== (current.category ?? '')) { next.category = value; changed.push('category'); }
      }
      if (patch.affect !== undefined) {
        const value = normalizeAffect(patch.affect);
        if (value !== (current.affect ?? 0)) { next.affect = value; changed.push('affect'); }
      }
      if (patch.importance !== undefined) {
        const value = Math.max(0, Math.min(3, Number.parseInt(String(patch.importance), 10) || 0));
        if (value !== (current.importance ?? 1)) { next.importance = value; changed.push('importance'); }
      }
      if (patch.evidenceType !== undefined) {
        const value = normalizeEvidenceType(patch.evidenceType);
        if (value !== (current.evidenceType ?? 'fact')) { next.evidenceType = value; changed.push('evidenceType'); }
      }
      if (patch.inferenceBasis !== undefined) {
        const value = oneLine(String(patch.inferenceBasis ?? ''), 300);
        if (value) assertNoSecrets(value);
        if (value !== (current.inferenceBasis ?? '')) { next.inferenceBasis = value; changed.push('inferenceBasis'); }
      }
      if (next.evidenceType === 'inference' && !next.inferenceBasis) {
        throw new TypeError('推断类记忆必须提供 inferenceBasis（推断依据）');
      }
      if (patch.confidence !== undefined) {
        const value = normalizeConfidence(patch.confidence);
        if (value !== (current.confidence ?? 100)) { next.confidence = value; changed.push('confidence'); }
      }
      if (patch.related !== undefined) {
        const value = [...new Set((Array.isArray(patch.related) ? patch.related : [])
          .map((id) => String(id).trim())
          .filter((id) => ENTRY_ID_RE.test(id) && id !== needle))];
        if (value.join('\u0000') !== (current.related ?? []).join('\u0000')) {
          next.related = value;
          changed.push('related');
        }
      }
      if (patch.supersedes !== undefined) {
        const value = ENTRY_ID_RE.test(String(patch.supersedes ?? '')) ? String(patch.supersedes) : '';
        if (value !== (current.supersedes ?? '')) { next.supersedes = value; changed.push('supersedes'); }
      }
      if (patch.supersededBy !== undefined) {
        const value = ENTRY_ID_RE.test(String(patch.supersededBy ?? '')) ? String(patch.supersededBy) : '';
        if (value !== (current.supersededBy ?? '')) { next.supersededBy = value; changed.push('supersededBy'); }
      }
      if (patch.validity !== undefined) {
        const value = normalizeValidity(patch.validity);
        if (value !== (current.validity ?? 'current')) { next.validity = value; changed.push('validity'); }
      }
      if (patch.validityReason !== undefined) {
        const value = oneLine(String(patch.validityReason ?? ''), 120);
        if (value) assertNoSecrets(value);
        if (value !== (current.validityReason ?? '')) { next.validityReason = value; changed.push('validityReason'); }
      }
      if (patch.validUntil !== undefined) {
        const value = String(patch.validUntil ?? '').trim();
        if (value !== (current.validUntil ?? '')) { next.validUntil = value; changed.push('validUntil'); }
      }
      if (patch.observedAt !== undefined) {
        const value = String(patch.observedAt ?? '').trim();
        if (value !== (current.observedAt ?? '')) { next.observedAt = value; changed.push('observedAt'); }
      }

      if (changed.length === 0) return { changed: false, entry: current, fields: [] };

      await this._appendRevision({
        ts: formatIsoWithOffset(this.now(), this.utcOffsetMinutes),
        id: needle,
        reason: oneLine(String(reason ?? ''), 120),
        changed,
        previous: current,
      });
      next.updatedAt = formatIsoWithOffset(this.now(), this.utcOffsetMinutes);
      rawEntries[index] = next;
      await this._atomicWrite(this.rawFile, rawDocument(rawEntries));
      await this.journal({ op: 'update', id: needle, fields: changed });
      // 「实质性内容更新」只认定正文/概述变化；标签、溯源等改动不算活跃。
      if (this.usage && (changed.includes('content') || changed.includes('summary'))) {
        await this.usage.recordContentUpdate(needle, next.updatedAt);
      }
      return { changed: true, entry: next, fields: changed };
    });
  }

  /**
   * v2.1：建立双向关联。关联只是索引，不改变正文与有效性。
   * 分两次 update 执行（各自独立加锁），避免重入同一把排队锁。
   */
  async link(fromId, toId) {
    const from = String(fromId ?? '').trim();
    const to = String(toId ?? '').trim();
    if (!ENTRY_ID_RE.test(from) || !ENTRY_ID_RE.test(to)) throw new TypeError('关联 ID 必须是 mem-xxxxxxxx 格式');
    if (from === to) throw new Error('不能把记忆关联到自己');
    const [a, b] = await Promise.all([this.get(from), this.get(to)]);
    if (!a) throw new Error(`没有找到记忆 ${from}`);
    if (!b) throw new Error(`没有找到记忆 ${to}`);
    const relatedOf = (entry, other) => [...new Set([...(entry.related ?? []), other])].filter((id) => id !== entry.id);
    const first = await this.update(from, { related: relatedOf(a, to) }, `link:${to}`);
    const second = await this.update(to, { related: relatedOf(b, from) }, `link:${from}`);
    await this.journal({ op: 'link', from, to, changed: Boolean(first.changed || second.changed) });
    return { linked: true, from: first.entry ?? a, to: second.entry ?? b };
  }

  /**
   * v2.1：标记失效（不删除，不写墓碑）。用于“这条已经不成立了”，
   * 历史仍可查、可被 memory_recall 读到。
   */
  async invalidate(id, reason = 'invalidated') {
    const entry = await this.get(id);
    if (!entry) throw new Error(`没有找到记忆 ${id}`);
    if (entry.status === 'deleted') throw new Error(`记忆 ${id} 已被删除`);
    const result = await this.update(id, {
      validity: 'expired',
      validityReason: oneLine(String(reason || 'invalidated'), 120),
    }, `invalidate:${oneLine(String(reason ?? ''), 60)}`);
    await this.journal({ op: 'invalidate', id, reason: oneLine(String(reason ?? ''), 120) });
    return { changed: result.changed, entry: result.entry ?? entry };
  }

  /**
   * v2.1：替代关系。旧条目转为历史并指向新条目，新条目记住它替代了谁。
   */
  async supersede(oldId, newId, reason = 'superseded') {
    const oldEntry = await this.get(oldId);
    const newEntry = await this.get(newId);
    if (!oldEntry) throw new Error(`没有找到旧记忆 ${oldId}`);
    if (!newEntry) throw new Error(`没有找到新记忆 ${newId}`);
    if (oldEntry.id === newEntry.id) throw new Error('不能自己替代自己');
    await this.update(oldId, {
      validity: 'historical',
      supersededBy: newEntry.id,
      validityReason: oneLine(String(reason ?? 'superseded'), 120),
    }, `supersede-by:${newEntry.id}`);
    const related = [...new Set([...(newEntry.related ?? []), oldEntry.id])].filter((id) => id !== newEntry.id);
    await this.update(newEntry.id, { supersedes: oldEntry.id, related }, `supersedes:${oldEntry.id}`);
    await this.journal({ op: 'supersede', oldId, newId, reason: oneLine(String(reason ?? ''), 120) });
    return { superseded: true, oldId, newId };
  }

  /**
   * 把一条记忆回退到某次修改之前的快照。
   * @param {string} id
   * @param {number|string} [version] 稳定 rev（rev-000001）或该记忆历史里的序号（从 1 开始）
   */
  async revert(id, version) {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      const needle = String(id ?? '').trim();
      if (!ENTRY_ID_RE.test(needle)) throw new TypeError('记忆 ID 必须是 mem-xxxxxxxx 格式');
      const list = await this.revisions(needle);
      if (list.length === 0) throw new Error(`记忆 ${needle} 没有修改历史`);

      let pick = list[list.length - 1];
      let versionLabel = `latest(${list.length})`;
      if (version !== undefined && version !== null && String(version).trim() !== '') {
        const rawVersion = String(version).trim();
        const byRev = list.find((record) => record.rev === rawVersion);
        if (byRev) {
          pick = byRev;
          versionLabel = byRev.rev;
        } else {
          const n = Number.parseInt(rawVersion, 10);
          if (!Number.isInteger(n) || n < 1 || n > list.length) {
            throw new Error(`版本必须是 rev-xxxxxx 或 1～${list.length} 之间的序号`);
          }
          pick = list[n - 1];
          versionLabel = String(n);
        }
      }

      const rawEntries = await this.listRaw();
      const index = rawEntries.findIndex((entry) => entry.id === needle);
      if (index < 0) throw new Error(`没有找到记忆 ${needle}`);
      const current = rawEntries[index];
      if (current.status === 'deleted') throw new Error(`记忆 ${needle} 已被删除，请先 memory_restore`);

      const targetContent = String(pick.previous.content ?? '');
      const fingerprint = contentFingerprint(targetContent);
      const blocked = this._findTombstoneByHash(fingerprint);
      const deleted = (await this.listAll(true, true)).find((entry) => isDeletedEntry(entry) && contentFingerprint(entry.content) === fingerprint);
      if (blocked || deleted) {
        const blockedId = blocked?.id ?? deleted?.id ?? '';
        const error = new Error(`回退目标包含已删除事实（${blockedId}），已拒绝；如确需恢复，请先 memory_restore`);
        error.code = 'TOMBSTONED';
        error.memoryId = blockedId;
        throw error;
      }

      const restored = {
        ...current,
        content: targetContent,
        summary: pick.previous.summary,
        tags: pick.previous.tags ?? [],
        trace: pick.previous.trace ?? '',
        quote: pick.previous.quote ?? '',
        quoteHash: pick.previous.quoteHash ?? '',
        evidence: pick.previous.evidence ?? [],
        updatedAt: formatIsoWithOffset(this.now(), this.utcOffsetMinutes),
      };

      await this._appendRevision({
        ts: formatIsoWithOffset(this.now(), this.utcOffsetMinutes),
        id: needle,
        reason: `revert to ${versionLabel}`,
        changed: ['revert'],
        previous: current,
      });
      rawEntries[index] = restored;
      await this._atomicWrite(this.rawFile, rawDocument(rawEntries));
      await this.journal({ op: 'revert', id: needle, version: versionLabel });
      return { changed: true, entry: restored, version: versionLabel };
    });
  }

  /**
   * 软删除一条记忆：保留正文与出处，只标记状态，并写入墓碑。
   * 重复删除也会补写缺失的墓碑（失败重试可修复）。
   */
  async forget(id, reason = '') {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      const needle = String(id ?? '').trim();
      if (!ENTRY_ID_RE.test(needle)) throw new TypeError('记忆 ID 必须是 mem-xxxxxxxx 格式');
      const cleanReason = oneLine(String(reason ?? ''), 120);
      assertNoSecrets(cleanReason);
      const stamp = () => formatIsoWithOffset(this.now(), this.utcOffsetMinutes);

      const rawEntries = await this.listRaw();
      const index = rawEntries.findIndex((entry) => entry.id === needle);
      if (index >= 0) {
        const entry = rawEntries[index];
        if (entry.status === 'deleted') {
          const repaired = !this._tombstones.has(entry.id);
          if (repaired) {
            await this._appendTombstone(entry);
            await this.journal({ op: 'repair-tombstone', id: entry.id });
          }
          return { changed: false, alreadyDeleted: true, repaired, entry };
        }
        entry.status = 'deleted';
        entry.deletedAt = stamp();
        entry.deleteReason = cleanReason;
        await this._atomicWrite(this.rawFile, rawDocument(rawEntries));
        await this._appendTombstone(entry);
        await this.journal({ op: 'delete', id: needle, reason: cleanReason, bytes: byteLength(entry.content) });
        return { changed: true, entry };
      }

      const archivedEntries = await this.listArchived();
      const archivedIndex = archivedEntries.findIndex((entry) => entry.id === needle);
      if (archivedIndex < 0) throw new Error(`没有找到记忆 ${needle}`);
      const archived = archivedEntries[archivedIndex];
      if (archived.status === 'deleted') {
        const repaired = !this._tombstones.has(archived.id);
        if (repaired) {
          await this._appendTombstone(archived);
          await this.journal({ op: 'repair-tombstone', id: archived.id });
        }
        return { changed: false, alreadyDeleted: true, repaired, entry: archived };
      }
      archived.status = 'deleted';
      archived.deletedAt = stamp();
      archived.deleteReason = cleanReason;
      await this._atomicWrite(this.archiveFile, archiveDocument(archivedEntries));
      await this._appendTombstone(archived);
      await this.journal({ op: 'delete', id: needle, reason: cleanReason, bytes: byteLength(archived.content) });
      return { changed: true, entry: archived };
    });
  }

  /**
   * 恢复资格检查：只有「活动区里被软删除的条目」或「确实在冷库里的条目」可以恢复。
   * 不存在的 ID、仍在活动的条目、从未落盘的条目都不允许恢复。
   * 只读，不改任何文件。
   */
  async restorable(id) {
    const needle = String(id ?? '').trim();
    if (!ENTRY_ID_RE.test(needle)) return { allowed: false, reason: 'bad-id', id: needle };
    const raw = await this.listRaw();
    const inRaw = raw.find((entry) => entry.id === needle);
    if (inRaw) {
      return inRaw.status === 'deleted'
        ? { allowed: true, layer: 'raw', id: needle, deleted: true }
        : { allowed: false, reason: 'already-active', layer: 'raw', id: needle, deleted: false };
    }
    const archived = await this.listArchived();
    const inArchive = archived.find((entry) => entry.id === needle);
    if (inArchive) {
      return { allowed: true, layer: 'archive', id: needle, deleted: inArchive.status === 'deleted' };
    }
    return { allowed: false, reason: 'missing', id: needle };
  }

  /**
   * 恢复一条软删除的记忆。重复恢复会清理残留墓碑。
   */
  async restore(id) {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      const needle = String(id ?? '').trim();
      if (!ENTRY_ID_RE.test(needle)) throw new TypeError('记忆 ID 必须是 mem-xxxxxxxx 格式');
      const eligibility = await this.restorable(needle);
      if (!eligibility.allowed && eligibility.reason === 'missing') {
        throw new Error(`没有找到记忆 ${needle}（不在活动区也不在冷库，不能恢复）`);
      }

      const rawEntries = await this.listRaw();
      const index = rawEntries.findIndex((entry) => entry.id === needle);
      if (index >= 0) {
        const entry = rawEntries[index];
        if (entry.status !== 'deleted') {
          const repaired = this._tombstones.has(needle);
          if (repaired) {
            await this._removeTombstone(needle);
            await this.journal({ op: 'repair-restore', id: needle });
          }
          return { changed: false, alreadyActive: true, repaired, entry };
        }
        entry.status = 'active';
        entry.deletedAt = '';
        entry.deleteReason = '';
        entry.archivedAt = '';
        entry.archiveReason = '';
        await this._atomicWrite(this.rawFile, rawDocument(rawEntries));
        await this._removeTombstone(needle);
        await this.journal({ op: 'restore', id: needle });
        if (this.usage) await this.usage.noteRestore(needle);
        // 恢复会让活动条数 +1：容量约束必须立刻生效；刚恢复的这条本身受保护，
        // 不允许容量约束在同一瞬间又把它搬回冷库。
        const overflow = await this._enforceLimits({ protectIds: [needle] });
        return {
          changed: true,
          entry,
          overflowArchived: overflow.archived || 0,
          overflowIds: overflow.ids ?? [],
          entryArchived: (overflow.ids ?? []).includes(needle),
        };
      }

      const archivedEntries = await this.listArchived();
      const archivedIndex = archivedEntries.findIndex((entry) => entry.id === needle);
      if (archivedIndex < 0) throw new Error(`没有找到记忆 ${needle}`);
      const archived = archivedEntries[archivedIndex];
      // 冷库里的条目（无论是否被软删除）都搬回短期记忆：恢复是显式动作，
      // 与「回忆只读」区分开。
      const revived = {
        ...archived,
        status: 'active',
        deletedAt: '',
        deleteReason: '',
        archivedAt: '',
        archiveReason: '',
        updatedAt: formatIsoWithOffset(this.now(), this.utcOffsetMinutes),
      };
      const rawText = await this._readText(this.rawFile);
      const rawBase = rawText.trimEnd() || RAW_HEADER;
      await this._atomicWrite(this.rawFile, `${rawBase}\n\n${renderEntry(revived)}\n`);
      await this._atomicWrite(this.archiveFile, archiveDocument(archivedEntries.filter((entry) => entry.id !== needle)));
      await this._removeTombstone(needle);
      await this.journal({ op: 'restore', id: needle, from: 'archive' });
      if (this.usage) await this.usage.noteRestore(needle);
      const overflow = await this._enforceLimits({ protectIds: [needle] });
      return {
        changed: true,
        entry: revived,
        overflowArchived: overflow.archived || 0,
        overflowIds: overflow.ids ?? [],
        entryArchived: (overflow.ids ?? []).includes(needle),
      };
    });
  }

  async _assertSummaryAllowed(body) {
    const ids = new Set([...String(body).matchAll(/\bmem-[0-9a-f]{8}\b/g)].map((match) => match[0]));
    const conflicts = new Set();
    // 2.4.2：单次读取活跃 + 冷库（含软删除）建立索引，替代「逐 ID 调 get 反复解析整个记忆库」。
    // 语义与原实现等价：get(id, true) = listAll(true,true).find(id)；listDeleted() = listAll(true,true) 中已删除项。
    const all = await this.listAll(true, true);
    const byId = new Map(all.map((entry) => [entry.id, entry]));
    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry || entry.status === 'deleted') conflicts.add(id);
    }
    // 旧摘要可能没有写 ID，只保留了概述；用较长的概述做保守冲突检测，宁可拒绝也不让已删事实回流。
    for (const entry of all) {
      if (entry.status !== 'deleted') continue;
      const phrase = oneLine(entry.summary ?? '', 80);
      if (phrase.length >= 8 && String(body).includes(phrase)) conflicts.add(entry.id);
    }
    if (conflicts.size > 0) {
      const list = [...conflicts];
      const error = new Error(`摘要引用了已删除或不存在的记忆：${list.join(', ')}；已拒绝写入，避免已删事实回到活动摘要`);
      error.code = 'SUMMARY_REFERENCES_DELETED';
      error.memoryIds = list;
      throw error;
    }
  }

  /** 只读检查 summary_history/index.json 与版本文件是否一致。 */
  async summaryIndexReport() {
    const files = await this.listSummaryVersions();
    const index = await this._readSummaryIndex();
    const fileVersions = new Set(files.map((name) => Number(SUMMARY_VERSION_RE.exec(name)[1])));
    const entryVersions = new Set(Object.keys(index.entries ?? {}).map(Number).filter(Number.isInteger));
    const missing = [...fileVersions].filter((version) => !entryVersions.has(version)).sort((a, b) => a - b);
    const extra = [...entryVersions].filter((version) => !fileVersions.has(version)).sort((a, b) => a - b);
    const mismatched = [];
    for (const version of [...fileVersions].filter((value) => entryVersions.has(value))) {
      const name = `${String(version).padStart(4, '0')}.md`;
      const entry = index.entries[String(version)];
      try {
        const body = stripHeader(await fs.readFile(path.join(this.historyDir, name), 'utf8'));
        const hash = sha256(body);
        if (entry?.hash !== hash || Number(entry?.bytes) !== byteLength(body)) {
          mismatched.push({ version, file: name, expectedHash: entry?.hash ?? '', actualHash: hash });
        }
      } catch (error) {
        mismatched.push({ version, file: name, reason: String(error?.message ?? error) });
      }
    }
    return {
      ok: missing.length === 0 && extra.length === 0 && mismatched.length === 0,
      files,
      entries: index.entries ?? {},
      maxVersion: Math.max(Number(index.maxVersion) || 0, ...fileVersions, 0),
      missing,
      extra,
      mismatched,
    };
  }

  /**
   * 安全修复 summary_history 索引：只补元数据，不删除/改写任何版本文件。
   * 写入前先备份旧 index.json，无法解析的版本文件会让整个修复中止。
   * @param {{apply?:boolean}} options
   */
  async repairSummaryIndex(options = {}) {
    const apply = options.apply === true;
    const report = await this.summaryIndexReport();
    if (apply && !this._initialized) await this.init();
    if (!apply) return { ...report, applied: false };

    const currentIndex = await this._readSummaryIndex();
    const next = { version: 1, maxVersion: 0, entries: {} };
    const errors = [];
    for (const name of report.files) {
      const version = Number(SUMMARY_VERSION_RE.exec(name)[1]);
      let body;
      try {
        body = stripHeader(await fs.readFile(path.join(this.historyDir, name), 'utf8'));
      } catch (error) {
        errors.push({ version, file: name, reason: String(error?.message ?? error) });
        continue;
      }
      const existing = currentIndex.entries?.[String(version)] ?? {};
      const stat = await fs.stat(path.join(this.historyDir, name));
      next.entries[String(version)] = {
        version,
        file: name,
        hash: sha256(body),
        bytes: byteLength(body),
        createdAt: existing.createdAt || formatIsoWithOffset(stat.mtime, this.utcOffsetMinutes),
        mode: existing.mode || 'unknown',
        reason: existing.reason || 'index-repair',
        protected: existing.protected === true,
        ...(existing.source ? { source: existing.source } : {}),
        ...(existing.locksHash ? { locksHash: existing.locksHash } : {}),
        ...(existing.recovered === true || report.missing.includes(version) ? { recovered: true } : {}),
      };
      next.maxVersion = Math.max(next.maxVersion, version);
    }
    if (errors.length > 0) {
      const error = new Error(`summary_history 索引修复中止：${errors.length} 个版本文件无法读取`);
      error.code = 'SUMMARY_INDEX_REPAIR_FAILED';
      error.details = errors;
      throw error;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    try {
      await fs.copyFile(this.summaryIndexFile, path.join(this.historyDir, `index.backup-${stamp}.json`));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        const failure = new Error(`summary_history 索引修复中止：旧索引备份失败（${String(error?.message ?? error)}）`);
        failure.code = 'SUMMARY_INDEX_BACKUP_FAILED';
        throw failure;
      }
    }
    await this._writeSummaryIndex(next);
    await this._writeState({ summaryVersion: Math.max(Number(this._state?.summaryVersion) || 0, next.maxVersion) });
    await this.journal({
      op: 'summary-index-repair',
      versions: Object.keys(next.entries).length,
      missing: report.missing.length,
      extra: report.extra.length,
      mismatched: report.mismatched.length,
    });
    this.summaryIndexState = { ...(await this.summaryIndexReport()), applied: true };
    return { ...this.summaryIndexState, applied: true, repairedVersions: report.missing.length + report.extra.length + report.mismatched.length };
  }

  async _assertSummaryIndexReady() {
    const report = await this.summaryIndexReport();
    this.summaryIndexState = report;
    if (!report.ok) {
      const error = new Error('summary_history 索引与版本文件不一致；已暂停长期记忆写入。请先运行 repair-summary-index 并确认结果');
      error.code = 'SUMMARY_INDEX_MISMATCH';
      error.report = report;
      throw error;
    }
  }

  /** 当前长期文档的哈希、锁定块和遗忘清单。 */
  async summaryMeta() {
    const text = await this.readSummary();
    const parsed = parseLockBlocks(text);
    return {
      text,
      hash: sha256(text),
      bytes: byteLength(text),
      mode: this._state?.summaryMode ?? 'auto',
      summaryVersion: Number(this._state?.summaryVersion) || 0,
      locks: lockSummaries(text),
      lockErrors: parsed.errors,
      forgotten: Array.isArray(this._state?.longTermForgotten) ? this._state.longTermForgotten : [],
    };
  }

  /** 用户明确从长期记忆删除的内容清单。 */
  longTermForgotten() {
    return [...(Array.isArray(this._state?.longTermForgotten) ? this._state.longTermForgotten : [])];
  }

  async _addLongTermForgotten(items, reason, scope = null) {
    const current = this.longTermForgotten();
    const known = new Set(current.map((item) => item.hash));
    const now = formatIsoWithOffset(this.now(), this.utcOffsetMinutes);
    for (const item of items) {
      const text = String(item?.content ?? item?.text ?? '').trim();
      if (!text) continue;
      const hash = forgottenFingerprint(text);
      if (known.has(hash)) continue;
      known.add(hash);
      // v2.2：同时记录近似指纹与来源作用域，供"同源重写拦截 + 重新表达放行"使用。
      current.push({
        hash,
        text,
        at: now,
        reason: String(reason ?? 'user-delete').slice(0, 120),
        bg: Array.isArray(item?.bg) ? item.bg : bigramSketch(text),
        ...(item?.origin ? { origin: item.origin } : {}),
        ...(scope ? { scope } : {}),
      });
    }
    await this._writeState({ longTermForgotten: current.slice(-500) });
    await this.journal({ op: 'long-term-forgotten', count: current.length, reason: String(reason ?? 'user-delete').slice(0, 120) });
    return this.longTermForgotten();
  }

  async _removeLongTermForgotten(hashes) {
    const remove = new Set(hashes ?? []);
    if (remove.size === 0) return this.longTermForgotten();
    const next = this.longTermForgotten().filter((item) => !remove.has(item.hash));
    await this._writeState({ longTermForgotten: next });
    await this.journal({ op: 'long-term-forgotten-remove', count: remove.size });
    return next;
  }

  /**
   * 用户编辑长期记忆；默认把变更段落自动锁定，并做版本 CAS。
   * @param {{text:string,expectedHash?:string,protectChanged?:boolean,reason?:string}} input
   */
  async updateLongTerm(input) {
    return this.withLongTermLock(() => this._updateLongTermUnlocked(input), { op: 'long-term-edit' });
  }

  async _updateLongTermUnlocked(input) {
    const current = await this.readSummary();
    const expected = input?.expectedHash ? String(input.expectedHash) : '';
    if (expected && expected !== sha256(current)) {
      const error = new Error('长期记忆已被其他写入更新，请重新加载后再保存');
      error.code = 'SUMMARY_CONFLICT';
      error.currentHash = sha256(current);
      throw error;
    }
    let next = String(input?.text ?? '').replace(/\r\n?/g, '\n').trim();
    // 2.4.2：引用校验来源 = 活跃 + 未删除的合法归档（listAll(true,false)），与最终写入防线一致。
    const citable = await this.listAll(true, false);
    validateLongTermSummary(next, {
      currentText: current,
      allowNewLocks: true,
      allowEmpty: true,
      maxBytes: this.maxContentBytes,
      memories: citable,
    });
    if (input?.protectChanged !== false) next = lockChangedBlocks(current, next);
    validateLongTermSummary(next, {
      currentText: current,
      allowNewLocks: true,
      allowEmpty: true,
      maxBytes: this.maxContentBytes,
      memories: citable,
    });
    const removed = removedLeafBlocks(current, next);
    if (removed.length > 0) {
      await this._addLongTermForgotten(
        removed.map((content) => ({ content })),
        input?.reason || 'user-edit-removed',
      );
    }
    const result = await this.writeSummary(next, {
      mode: this._state?.summaryMode === 'manual' ? 'manual' : 'auto',
      expectedHash: sha256(current),
      reason: input?.reason || 'user-edit',
      source: 'user',
    });
    return { ...result, text: next, hash: sha256(next) };
  }

  /** 解锁一个长期块，保留内容，让 AI 下次可以演化它。 */
  async unlockLongTermBlock(id, reason = 'user-unlock') {
    return this.withLongTermLock(async () => {
      const current = await this.readSummary();
      const next = unlockBlock(current, id);
      const result = await this.writeSummary(next, {
        mode: this._state?.summaryMode === 'manual' ? 'manual' : 'auto',
        expectedHash: sha256(current),
        reason,
        source: 'user',
      });
      return { ...result, text: next, hash: sha256(next), lockId: id };
    }, { op: 'long-term-unlock' });
  }

  /**
   * 删除一个长期块，并把内容写入遗忘清单，防止自动合成复活。
   * 支持锁定块 id，或按段落全文精确删除。
   */
  async forgetLongTermBlock(input = {}) {
    return this.withLongTermLock(() => this._forgetLongTermBlockUnlocked(input), { op: 'long-term-forget' });
  }

  async _forgetLongTermBlockUnlocked(input = {}) {
    const current = await this.readSummary();
    let removed;
    let next;
    if (input.id) {
      const parsed = removeBlock(current, String(input.id));
      next = parsed.text;
      removed = parsed.content;
    } else {
      const parsed = removeParagraph(current, String(input.text ?? ''));
      next = parsed.text;
      removed = parsed.content;
    }
    validateLongTermSummary(next, {
      allowNewLocks: true,
      allowEmpty: true,
      maxBytes: this.maxContentBytes,
      // 2.4.2：按段遗忘后的剩余摘要同样允许引用合法归档来源。
      memories: await this.listAll(true, false),
    });
    // 先记遗忘，再删文档：即使写文档失败，也不会让 AI 重新引入这条内容。
    await this._addLongTermForgotten([{ content: removed }], input.reason || 'user-forget-long-term');
    const result = await this.writeSummary(next, {
      mode: this._state?.summaryMode === 'manual' ? 'manual' : 'auto',
      expectedHash: sha256(current),
      reason: input.reason || 'user-forget-long-term',
      source: 'user',
    });
    return { ...result, text: next, hash: sha256(next), removed };
  }

  /**
   * 短期删除后的长期清洗：移除仅由被删条目支持的 claim，并把 removed claim 加入遗忘清单。
   * 如果长期目录无法写入（例如索引损坏），仍由注入过滤层兜底。
   */
  async scrubLongTermForDeleted(entries = []) {
    return this.withLongTermLock(() => this._scrubLongTermForDeletedUnlocked(entries), { op: 'long-term-scrub' });
  }

  async _scrubLongTermForDeletedUnlocked(entries = []) {
    const current = await this.readSummary();
    if (!current) return { changed: false, removedLines: 0 };
    const deletedIds = (entries ?? []).map((entry) => entry.id).filter(Boolean);
    const scrubbed = scrubSummaryForDeleted(current, deletedIds, entries);
    if (scrubbed.text === current || scrubbed.removedLines === 0) {
      return { changed: false, removedLines: 0, text: current };
    }
    // 先记遗忘，再删文档；即使写文档失败，注入过滤层也不会再展示这些 claim。
    await this._addLongTermForgotten(
      scrubbed.removedContents.map((content) => ({ content })),
      'short-term-deleted',
    );
    const result = await this.writeSummary(scrubbed.text, {
      mode: this._state?.summaryMode === 'manual' ? 'manual' : 'auto',
      expectedHash: sha256(current),
      reason: 'short-term-deleted',
      source: 'system',
    });
    return { ...result, changed: result.changed, removedLines: scrubbed.removedLines, text: scrubbed.text };
  }

  async _readSummaryIndex() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.summaryIndexFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') return parsed;
    } catch {
      // 没有索引时从文件名推导。
    }
    return { version: 1, maxVersion: 0, entries: {} };
  }

  async _writeSummaryIndex(index) {
    await this._atomicWrite(this.summaryIndexFile, `${JSON.stringify(index, null, 2)}\n`);
  }

  async _archiveSummary(current, meta = {}) {
    const body = stripHeader(current);
    if (!body) return null;
    const hash = sha256(body);
    const index = await this._readSummaryIndex();
    for (const entry of Object.values(index.entries)) {
      if (entry?.hash === hash) return { skipped: true, version: entry.version };
    }
    const files = await this.listSummaryVersions();
    let maxVersion = Math.max(Number(this._state?.summaryVersion) || 0, Number(index.maxVersion) || 0);
    for (const name of files) {
      const match = SUMMARY_VERSION_RE.exec(name);
      if (match) maxVersion = Math.max(maxVersion, Number(match[1]));
    }
    let version = maxVersion + 1;
    let file = path.join(this.historyDir, `${String(version).padStart(4, '0')}.md`);
    while (true) {
      try {
        await fs.access(file);
        version += 1;
        file = path.join(this.historyDir, `${String(version).padStart(4, '0')}.md`);
      } catch {
        break;
      }
    }
    await this._atomicWrite(file, summaryDocument(body));
    index.version = 1;
    index.maxVersion = version;
    index.entries[String(version)] = {
      version,
      file: path.basename(file),
      hash,
      bytes: byteLength(body),
      createdAt: formatIsoWithOffset(this.now(), this.utcOffsetMinutes),
      mode: meta.mode ?? this._state?.summaryMode ?? 'auto',
      reason: meta.reason ?? '',
      protected: meta.protected === true,
      ...(meta.source ? { source: String(meta.source).slice(0, 40) } : {}),
      ...(meta.locksHash ? { locksHash: String(meta.locksHash) } : {}),
      ...(meta.sourceHash ? { sourceHash: String(meta.sourceHash) } : {}),
    };
    await this._pruneSummaryVersions(index);
    await this._writeSummaryIndex(index);
    await this._writeState({ summaryVersion: version });
    return { version, file, hash, bytes: byteLength(body) };
  }

  async _pruneSummaryVersions(index) {
    const versions = Object.keys(index.entries)
      .map((key) => ({ key, ...index.entries[key] }))
      .filter((item) => Number.isInteger(Number(item.version)))
      .sort((a, b) => Number(a.version) - Number(b.version));
    if (versions.length <= this.keepSummaryVersions) return;
    const removable = versions.filter((item) => !item.protected).slice(0, Math.max(0, versions.length - this.keepSummaryVersions));
    for (const item of removable) {
      try {
        await fs.rm(path.join(this.historyDir, item.file || `${String(item.version).padStart(4, '0')}.md`), { force: true });
      } catch {
        // 删除旧版本失败不阻塞新版本写入。
      }
      delete index.entries[String(item.version)];
    }
  }

  /**
   * 写入工作区摘要。相同正文不重复归档；manual/rollback 版本受保护。
   * @param {string} text
   * @param {{mode?:'auto'|'manual', archive?:boolean, protected?:boolean, reason?:string}} options
   */
  async writeSummary(text, options = {}) {
    return this.withLongTermLock(() => this._writeSummaryUnlocked(text, options), { op: 'summary-write' });
  }

  async _writeSummaryUnlocked(text, options = {}) {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      await this._assertSummaryIndexReady();
      const body = stripHeader(String(text ?? '')).replace(/\r\n?/g, '\n').trim();
      if (body) {
        assertNoSecrets(body);
        const parsedLocks = parseLockBlocks(body);
        if (parsedLocks.errors.length > 0) {
          const error = new Error(`长期记忆锁定块格式错误：${parsedLocks.errors[0].reason}`);
          error.code = 'SUMMARY_LOCK_INVALID';
          throw error;
        }
        await this._assertSummaryAllowed(body);
      }
      const mode = options.mode === 'manual' ? 'manual' : 'auto';
      const current = await this.readSummary();
      const currentHash = sha256(current);
      if (options.expectedHash !== undefined && String(options.expectedHash) !== currentHash) {
        const error = new Error('长期记忆已被其他写入更新，请重新加载后再保存');
        error.code = 'SUMMARY_CONFLICT';
        error.currentHash = currentHash;
        throw error;
      }
      if (body === current) {
        if (this._state?.summaryMode !== mode) {
          await this._writeState({ summaryMode: mode });
          await this.journal({ op: 'summary-mode', mode });
          return { changed: true, modeChanged: true, mode, bytes: byteLength(body), hash: currentHash };
        }
        return { changed: false, mode, bytes: byteLength(body), hash: currentHash };
      }
      const locks = parseLockBlocks(body).blocks;
      const locksHash = summarySha256(JSON.stringify(locks.map((block) => [block.id, block.content])));
      const previousLocks = parseLockBlocks(current).blocks;
      const previousLocksHash = summarySha256(JSON.stringify(previousLocks.map((block) => [block.id, block.content])));
      if (current && options.archive !== false) {
        await this._archiveSummary(current, {
          mode: this._state?.summaryMode,
          reason: options.reason ?? 'before-write',
          protected: options.protected ?? this._state?.summaryMode === 'manual',
          source: options.source,
          locksHash: previousLocksHash,
          sourceHash: options.sourceHash,
        });
      }
      await this._atomicWrite(this.summaryFile, summaryDocument(body));
      await this._writeState({ summaryMode: mode, summaryHash: sha256(body) });
      await this.journal({
        op: 'summary',
        mode,
        bytes: byteLength(body),
        reason: options.reason ?? '',
        source: options.source ?? '',
        locks: locks.length,
      });
      return {
        changed: true,
        mode,
        bytes: byteLength(body),
        hash: sha256(body),
        locks: locks.length,
        locksHash,
      };
    });
  }

  /**
   * 把摘要回滚到 summary_history 中的某个版本。
   * 目标摘要若引用已删除记忆则拒绝，避免已删事实回到活动摘要。
   */
  async rollbackSummary(version) {
    return this.withLongTermLock(() => this._rollbackSummaryUnlocked(version), { op: 'summary-rollback' });
  }

  async _rollbackSummaryUnlocked(version) {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      this._assertWritable();
      await this._assertSummaryIndexReady();
      const raw = String(version ?? '').trim().replace(/\.md$/i, '');
      if (!/^\d+$/.test(raw)) throw new TypeError('摘要版本号必须是数字');
      const name = `${String(Number(raw)).padStart(4, '0')}.md`;
      const file = path.join(this.historyDir, name);
      let text;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') throw new Error(`摘要版本 ${name} 不存在`);
        throw error;
      }
      const body = stripHeader(text);
      await this._assertSummaryAllowed(body);
      const hash = sha256(body);
      const current = await this.readSummary();
      if (current === body) {
        if (this._state?.summaryMode !== 'manual') await this._writeState({ summaryMode: 'manual' });
        return { changed: false, version: name, hash, mode: 'manual' };
      }

      if (current) {
        await this._archiveSummary(current, { mode: this._state?.summaryMode, reason: 'before-rollback', protected: true });
      }
      await this._atomicWrite(this.summaryFile, summaryDocument(body));
      await this._writeState({ summaryMode: 'manual', summaryHash: hash });
      await this.journal({ op: 'rollback', version: name, bytes: byteLength(body), hash });
      return { changed: true, version: name, bytes: byteLength(body), hash, mode: 'manual' };
    });
  }

  /** 读取工作区摘要正文。 */
  async readSummary() {
    return stripHeader(await this._readText(this.summaryFile));
  }

  /** 显式切换摘要模式；manual → auto 的回程入口。 */
  async setSummaryMode(mode) {
    return this._exclusive(async () => {
      if (!this._initialized) await this.init();
      if (mode !== 'auto' && mode !== 'manual') throw new TypeError('摘要模式只能是 auto 或 manual');
      const changed = (this._state?.summaryMode ?? 'auto') !== mode;
      if (changed) {
        await this._writeState({ summaryMode: mode });
        await this.journal({ op: 'summary-mode', mode });
      }
      return { changed, mode };
    });
  }

  /** 读取全局摘要正文；未配置全局目录时返回空字符串。 */
  async readGlobalSummary() {
    if (!this.globalSummaryFile) return '';
    return stripHeader(await this._readText(this.globalSummaryFile));
  }

  /** summary_history 中的版本文件名，按版本排序。 */
  async listSummaryVersions() {
    let files = [];
    try {
      files = await fs.readdir(this.historyDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return files.filter((name) => SUMMARY_VERSION_RE.test(name)).sort((a, b) => Number(SUMMARY_VERSION_RE.exec(a)[1]) - Number(SUMMARY_VERSION_RE.exec(b)[1]));
  }

  /** 摘要版本元数据，供设置页显示。 */
  async listSummaryVersionInfo() {
    const index = await this._readSummaryIndex();
    return (await this.listSummaryVersions()).map((name) => {
      const version = Number(SUMMARY_VERSION_RE.exec(name)[1]);
      const meta = index.entries[String(version)] ?? {};
      return {
        version,
        name,
        hash: meta.hash ?? '',
        bytes: meta.bytes ?? 0,
        createdAt: meta.createdAt ?? '',
        mode: meta.mode ?? '',
        reason: meta.reason ?? '',
        protected: meta.protected === true,
      };
    });
  }

  /** 记忆库统计，用于状态工具和报告。 */
  async stats() {
    const rawEntries = await this.listRaw();
    const active = rawEntries.filter(isActiveEntry);
    const deleted = await this.listDeleted();
    const archived = await this.listArchived();
    const summary = await this.readSummary();
    const locks = parseLockBlocks(summary);
    return {
      activeCount: active.length,
      archivedCount: archived.length,
      archivedActiveCount: archived.filter(isActiveEntry).length,
      archivedDeletedCount: archived.filter(isDeletedEntry).length,
      deletedCount: deleted.length,
      tombstoneCount: this._tombstones.size,
      maxActiveMemories: this.maxActiveMemories,
      rawBytes: byteLength(rawDocument(active)),
      rawTotalBytes: byteLength(rawDocument(rawEntries)),
      rawArchiveMaxBytes: this.rawArchiveMaxBytes,
      archiveBytes: byteLength(await this._readText(this.archiveFile)),
      summaryBytes: byteLength(summary),
      summaryHash: sha256(summary),
      summaryMode: this._state?.summaryMode ?? 'auto',
      summaryVersion: Number(this._state?.summaryVersion) || 0,
      summaryVersions: (await this.listSummaryVersions()).length,
      longTermLocks: locks.blocks.length,
      longTermLockErrors: locks.errors.length,
      longTermForgotten: Array.isArray(this._state?.longTermForgotten) ? this._state.longTermForgotten.length : 0,
      summaryIndexOk: this.summaryIndexState?.ok !== false,
      summaryIndexMissing: this.summaryIndexState?.missing?.length ?? 0,
      summaryIndexExtra: this.summaryIndexState?.extra?.length ?? 0,
      summaryIndexMismatched: this.summaryIndexState?.mismatched?.length ?? 0,
      parseErrors: this.parseErrors.raw.length + this.parseErrors.archive.length,
      parseErrorDetails: [...this.parseErrors.raw, ...this.parseErrors.archive].map((item) => ({ id: item.id, reason: item.reason, line: item.index })),
      stateRecovered: this.stateRecovery !== null,
      stateRecovery: this.stateRecovery,
    };
  }

  /** 读取 journal 最近的若干条事件，供设置页展示。 */
  async recentEvents(limit = 3) {
    const text = await this._readText(this.journalFile);
    return text
      .split('\n')
      .filter(Boolean)
      .slice(-Math.max(1, limit))
      .map((line) => {
        try {
          const event = JSON.parse(line);
          return { op: event.op ?? '', id: event.id ?? '', ts: event.ts ?? '' };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();
  }

  /** 等待所有排队写入落盘。 */
  async close() {
    await this._queue.catch(() => {});
  }
}
