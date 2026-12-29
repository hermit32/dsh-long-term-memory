/**
 * 记忆生命周期与情感显著性（v2.1）。
 *
 * 纯函数：新增 / 补充 / 修正 / 合并 / 失效 / 替代 / 归档 / 删除
 * 的状态判定、历史记录格式与合并计划都放在这里，方便独立测试。
 * @module dsh-memory-feiyu/lifecycle
 */
import { categoryPath, isTransientCategory } from './taxonomy.js';

/** 有效性取值。current=当前有效；historical=被替代但仍属历史；expired=过期失效。 */
export const VALIDITY_VALUES = Object.freeze(['current', 'historical', 'expired']);
export const VALIDITY_LABELS = Object.freeze({
  current: '当前有效',
  historical: '历史（已被替代）',
  expired: '已失效',
});

/** 证据类型：明确事实 / 模型推断。 */
export const EVIDENCE_TYPES = Object.freeze(['fact', 'inference']);

/** 规范化有效性字段。 */
export function normalizeValidity(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (VALIDITY_VALUES.includes(raw)) return raw;
  if (raw === '历史' || raw === 'historical' || raw === 'superseded') return 'historical';
  if (raw === '失效' || raw === 'expired' || raw === 'invalid') return 'expired';
  return 'current';
}

/** 规范化证据类型。 */
export function normalizeEvidenceType(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (EVIDENCE_TYPES.includes(raw)) return raw;
  if (raw === '推断' || raw === 'guess' || raw === 'inferred') return 'inference';
  return 'fact';
}

/** 情感分归一：0～5 的整数。 */
export function normalizeAffect(value) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(n)) return 0;
  return Math.max(0, Math.min(5, n));
}

/** 可信度归一：0～100 的整数。 */
export function normalizeConfidence(value) {
  if (value === undefined || value === null || value === '') return 100;
  const n = Number.parseFloat(String(value));
  if (!Number.isFinite(n)) return 100;
  const scaled = n <= 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(scaled)));
}

function parseTime(value) {
  if (!value) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 计算条目在给定时刻的有效性状态。
 * @param {object} entry
 * @param {Date|number} [now]
 * @returns {'deleted'|'archived'|'superseded'|'expired'|'current'}
 */
export function validityOf(entry, now = new Date()) {
  if (!entry) return 'expired';
  if (entry.status === 'deleted') return 'deleted';
  if (entry.archivedAt) return 'archived';
  const validity = normalizeValidity(entry.validity);
  if (validity === 'expired') return 'expired';
  if (validity === 'historical') return 'superseded';
  if (entry.supersededBy) return 'superseded';
  const until = parseTime(entry.validUntil);
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (until !== null && Number.isFinite(nowMs) && until <= nowMs) return 'expired';
  return 'current';
}

/** 是否属于“当前有效、可以参与注入与合成”的记忆。 */
export function isEffective(entry, now = new Date()) {
  return validityOf(entry, now) === 'current';
}

/**
 * 判断一条短期记忆是否该按 TTL 失效。
 * 只对「近期状态」类生效，避免把情绪固化成长期人格。
 */
export function shouldExpire(entry, now = new Date(), ttlHours = 720) {
  if (!entry) return false;
  const category = String(entry.category ?? '');
  if (!isTransientCategory(category)) return false;
  if (normalizeValidity(entry.validity) !== 'current' || entry.supersededBy) return false;
  if (entry.validUntil) return false;
  const created = parseTime(entry.createdAt);
  if (created === null) return false;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  return nowMs - created > Math.max(1, ttlHours) * 3_600_000;
}

const AFFECT_SIGNALS = Object.freeze({
  affect: ['开心', '难过', '哭', '心疼', '感动', '生气', '委屈', '害怕', '喜欢', '爱', '想', '舍不得', '愧疚', '骄傲'],
  memorial: ['第一次', '那天', '记得', '纪念', '约定', '一起', '曾经', '后来', '回忆', '当时'],
  continuity: ['以后', '一直', '每次', '照旧', '老规矩', '还是', '一直都会', '约定'],
  growth: ['学会', '明白', '想通', '改变', '决定', '不再', '长大', '进步', '放下'],
  future: ['下次', '之后', '计划', '期待', '想要', '回头', '等', '将来', '准备'],
});

function signalCount(text, keywords) {
  let hits = 0;
  for (const keyword of keywords) if (text.includes(keyword)) hits += 1;
  return hits;
}

/**
 * 情感显著性评分（0～5 分共用同一量纲）。
 * 情感意义 / 纪念价值 / 关系连续性 / 个人成长 / 未来关联。
 * @param {object} entry
 * @returns {{affect:number,memorial:number,continuity:number,growth:number,future:number,total:number,level:'high'|'medium'|'low',basis:string[]}}
 */
export function scoreSignificance(entry = {}) {
  const text = [entry.content, entry.summary, entry.quote, (entry.tags ?? []).join(' ')].join('\n');
  const raw = (key) => Math.min(5, signalCount(text, AFFECT_SIGNALS[key]));
  const dimensions = {
    affect: raw('affect'),
    memorial: raw('memorial'),
    continuity: raw('continuity'),
    growth: raw('growth'),
    future: raw('future'),
  };
  const declared = normalizeAffect(entry.affect);
  if (declared > dimensions.affect) dimensions.affect = declared;
  const importance = Math.max(0, Math.min(3, Number(entry.importance ?? 1) || 0));
  const total = dimensions.affect + dimensions.memorial + dimensions.continuity + dimensions.growth + dimensions.future + importance;
  const level = total >= 10 ? 'high' : total >= 4 ? 'medium' : 'low';
  const basis = Object.entries(dimensions).filter(([, value]) => value > 0).map(([key, value]) => `${key}=${value}`);
  return { ...dimensions, total, level, basis };
}

/** 沿 supersedes 链向上取到最早一条，用于“历史变化”展示。 */
export function supersessionChain(entries, id, maxDepth = 20) {
  const byId = new Map((entries ?? []).map((entry) => [entry.id, entry]));
  const chain = [];
  let current = byId.get(String(id ?? ''));
  let guard = 0;
  while (current && guard < maxDepth) {
    chain.push(current);
    const nextId = current.supersedes;
    current = nextId ? byId.get(nextId) : null;
    guard += 1;
  }
  return chain;
}

/** 描述一条记忆的生命周期状态，用于工具输出。 */
export function describeLifecycle(entry, now = new Date()) {
  const state = validityOf(entry, now);
  const node = entry?.category ? categoryPath(entry.category) : '（未分类）';
  const parts = [`状态=${state}`, `分类=${node}`];
  if (entry?.supersedes) parts.push(`替代=${entry.supersedes}`);
  if (entry?.supersededBy) parts.push(`被替代=${entry.supersededBy}`);
  if (entry?.validUntil) parts.push(`有效至=${entry.validUntil}`);
  if (Array.isArray(entry?.related) && entry.related.length > 0) parts.push(`关联=${entry.related.join('|')}`);
  return parts.join('；');
}

/** 变更字段差异（用于历史记录）。 */
export function diffFields(previous = {}, next = {}, keys = ['content', 'summary', 'tags', 'category', 'validity', 'importance', 'affect', 'related', 'supersedes', 'supersededBy', 'validUntil']) {
  const changed = [];
  for (const key of keys) {
    const left = Array.isArray(previous[key]) ? previous[key].join('\u0000') : previous[key];
    const right = Array.isArray(next[key]) ? next[key].join('\u0000') : next[key];
    if ((left ?? '') !== (right ?? '')) changed.push(key);
  }
  return changed;
}

/** 生成一条变更历史记录（写入 history/*.jsonl）。 */
export function historyRecord(input = {}) {
  const action = String(input.action ?? 'update');
  return {
    at: String(input.at ?? new Date().toISOString()),
    action,
    id: String(input.id ?? ''),
    reason: String(input.reason ?? '').slice(0, 200),
    fields: Array.isArray(input.fields) ? input.fields : [],
    before: input.before ? {
      summary: String(input.before.summary ?? ''),
      category: String(input.before.category ?? ''),
      validity: normalizeValidity(input.before.validity),
      content: String(input.before.content ?? '').slice(0, 2000),
    } : null,
    after: input.after ? {
      summary: String(input.after.summary ?? ''),
      category: String(input.after.category ?? ''),
      validity: normalizeValidity(input.after.validity),
      content: String(input.after.content ?? '').slice(0, 2000),
    } : null,
    relatedIds: Array.isArray(input.relatedIds) ? input.relatedIds : [],
  };
}

/**
 * 合并计划：多条记忆 → 一条新的合并记忆。
 * 只做确定性的文本整合，不编造内容；调用方负责决定是否再交给模型润色。
 */
export function planMerge(entries, options = {}) {
  const list = (entries ?? []).filter(Boolean);
  if (list.length < 2) throw new Error('合并至少需要两条记忆');
  const ordered = [...list].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.id).localeCompare(String(b.id)));
  const tags = [...new Set(ordered.flatMap((entry) => entry.tags ?? []))];
  const related = [...new Set(ordered.flatMap((entry) => [entry.id, ...(entry.related ?? [])]))];
  const category = options.category && String(options.category).trim()
    ? options.category
    : pickCategory(ordered);
  const importance = Math.max(...ordered.map((entry) => Math.max(0, Math.min(3, Number(entry.importance ?? 1) || 0))));
  const affect = Math.max(...ordered.map((entry) => normalizeAffect(entry.affect)));
  const content = options.content && String(options.content).trim()
    ? String(options.content).trim()
    : ordered.map((entry) => `【并入 ${entry.id}】${String(entry.content ?? '').trim()}`).join('\n');
  const summary = String(options.summary ?? '').trim() || `合并：${ordered.map((entry) => entry.summary || entry.id).join('；')}`.slice(0, 120);
  return {
    content,
    summary,
    tags,
    related,
    category,
    importance,
    affect,
    mergedFrom: ordered.map((entry) => entry.id),
    sources: ordered,
  };
}

function pickCategory(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const id = String(entry.category ?? '').trim();
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if (counts.size === 0) return '';
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
}

/** 记忆是否满足“情感记忆”入库条件（允许无工作价值，但要有情感/纪念/连续性意义）。 */
export function isEmotionallySignificant(entry, options = {}) {
  const threshold = Number(options.threshold ?? 3);
  const score = scoreSignificance(entry);
  if (normalizeAffect(entry.affect) >= 3) return true;
  return score.total >= threshold;
}
