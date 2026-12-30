/**
 * 统一记忆检索（v2.2）。
 *
 * 把六类记忆来源映射成同一种候选结构，统一打分、状态标注、去重、关联追溯与预算裁剪：
 *   长期摘要小节 / 活跃记忆 / 历史冷库 / 共同回忆录 / 浮动核心 / 关联链
 *
 * 设计约束：
 * - 纯函数：不读写文件、不调用模型、不发网络请求；数据由调用方（index.js）提供。
 * - 冷库只读：读取不会把条目搬回活跃层（本模块没有任何写入路径）。
 * - 删除/遗忘内容永不返回：调用方传入 forbidden 指纹集合，命中即丢弃。
 * - 相似度可插拔：options.similarity 为空时用 bigram 指纹；后续换成 Embedding 只替换实现。
 *
 * @module dsh-memory-feiyu/unified
 */
import { scoreEntry, tokenize } from './search.js';
import { byteLength, estimateTokens, oneLine, sha256, sketchOverlap, bigramSketch } from './text.js';
import { scoreText } from './retrieval.js';
import { categoryPath } from './taxonomy.js';
import { fuseCandidates } from './embedding/fusion.js';

export const UNIFIED_SOURCES = Object.freeze(['summary', 'active', 'archive', 'memoir', 'core', 'related']);

export const SOURCE_LABEL = Object.freeze({
  summary: '长期摘要',
  active: '活跃记忆',
  archive: '历史冷库',
  memoir: '共同回忆',
  core: '浮动核心',
  related: '关联记忆',
});

export const STATUS_LABEL = Object.freeze({
  current: '当前有效',
  historical: '历史事实',
  superseded: '已被替代',
  expired: '已过期',
  inferred: '模型推测',
});

export const RECALL_HEADER = '## 相关记忆（按当前对话召回 · 自动）';
export const RECALL_SOURCE_KIND_V2 = 'feiyu-memory-recall';

/** 时间表达：用于给"某个时间点"的提问加权。 */
const TIME_HINT_RE = /(20\d{2})\s*年|(\d{1,2})\s*月|(\d{1,2})\s*[日号]|昨天|前天|上周|上个月|去年|前年|最近|那次|当时/;

function charLen(text) {
  return Array.from(String(text ?? '')).length;
}

function parseTime(value) {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isNaN(parsed) ? 0 : parsed;
}

function dayKey(value) {
  const text = String(value ?? '');
  return text.slice(0, 10);
}

/** 提取查询里的时间线索（年/月/相对时间），用于时间加成。 */
export function extractTimeHints(queryText) {
  const text = String(queryText ?? '');
  const hints = { years: [], months: [], relative: [], raw: [] };
  if (!TIME_HINT_RE.test(text)) return hints;
  hints.raw.push(...(text.match(TIME_HINT_RE) ?? []));
  for (const match of text.matchAll(/(20\d{2})\s*年/g)) hints.years.push(match[1]);
  for (const match of text.matchAll(/(\d{1,2})\s*月/g)) hints.months.push(String(Number(match[1])).padStart(2, '0'));
  for (const word of ['昨天', '前天', '上周', '上个月', '去年', '前年', '最近']) {
    if (text.includes(word)) hints.relative.push(word);
  }
  return hints;
}

/**
 * 记忆状态判定。
 * @param {object} entry
 * @param {{now?:number, source?:string}} options
 * @returns {'current'|'historical'|'superseded'|'expired'|'inferred'}
 */
export function classifyEntryStatus(entry, options = {}) {
  const now = Number(options.now ?? Date.now());
  const validity = String(entry?.validity ?? '').toLowerCase();
  if (validity === 'superseded' || validity === 'replaced') return 'superseded';
  if (validity === 'expired') return 'expired';
  const expiresAt = parseTime(entry?.expiresAt ?? entry?.validUntil ?? '');
  if (expiresAt > 0 && expiresAt < now) return 'expired';
  if (options.source === 'archive' || String(entry?.status ?? '') === 'archived') return 'historical';
  if (String(entry?.evidenceType ?? '') === 'inference') return 'inferred';
  return 'current';
}

const STATUS_PENALTY = Object.freeze({
  current: 0,
  inferred: -3,
  historical: -2,
  superseded: -10,
  expired: -14,
});

/** 状态是否允许返回：历史事实与推测始终可用；已过期/已被替代只在历史提问时提供。 */
export function statusAllowed(status, options = {}) {
  if (status === 'superseded') return options.historyIntent === true && options.allowSuperseded === true;
  if (status === 'expired') return options.historyIntent === true;
  return true;
}

/** v2.2：只用品 2 字以上的 token 打分，避免单字噪声；同时过滤功能词 bigram。 */
const STOP_TOKENS = new Set([
  '一个', '这个', '那个', '什么', '怎么', '可以', '我们', '你们', '他们', '她们', '自己',
  '现在', '时候', '因为', '所以', '但是', '如果', '就是', '不是', '还是', '已经', '没有',
  '知道', '觉得', '帮我', '一下', '一些', '有点', '真的', '然后', '而且', '或者', '不过',
  '这样', '那样', '这里', '那里', '今天', '明天', '昨天', '多少', '哪些', '哪个',
]);

function meaningfulTokens(tokens) {
  const list = (tokens ?? []).filter((token) => {
    const text = String(token);
    if (Array.from(text).length < 2) return false;
    if (STOP_TOKENS.has(text)) return false;
    return true;
  });
  return list.length > 0 ? list : (tokens ?? []);
}

/** 命中多少个"不同"的查询词（用于过滤只有一个泛词命中的噪声结果）。 */
function distinctHits(text, tokens) {
  const haystack = String(text ?? '').toLowerCase();
  let count = 0;
  for (const token of tokens ?? []) {
    if (haystack.includes(String(token).toLowerCase())) count += 1;
  }
  return count;
}

/** 相关性门槛：至少两个不同词命中，或单一强命中（分数足够高）。 */
// 2C4.1：自动召回不能因为“的/是/最喜/描述”这类通用词元命中就注入无关记忆。
// 对中文单字和含高频虚词的 n-gram 做保守弱化；保留较长、具体的词元作为锚点。
const WEAK_QUERY_TOKENS = new Set([
  '描述', '说明', '介绍', '分析', '评估', '研究', '资料', '方法', '情况', '问题', '内容', '关系', '影响', '作用', '结果', '方面',
  '过程', '方式', '一下', '什么', '怎么', '哪些', '哪里', '哪个', '如何', '为什么', '是否', '有没有', '多少', '知道', '记得',
  '告诉', '可能', '应该', '需要', '觉得', '认为', '看看', '说说', '聊聊', '时候', '东西', '事情',
]);
const WEAK_QUERY_CHARS = new Set(Array.from('的了是吗呢吧啊是在有和与及或就都也很最不太更没无之于以而其它此该每各些这那我你他她它们请帮能会要可怎样么哪什'));

function meaningfulQueryTokens(tokens) {
  return (tokens ?? []).filter((token) => {
    const value = String(token ?? '').toLowerCase();
    const chars = Array.from(value);
    if (chars.length < 2) return false;
    if (WEAK_QUERY_TOKENS.has(value)) return false;
    if (chars.some((ch) => WEAK_QUERY_CHARS.has(ch))) return false;
    return true;
  });
}

function strongEnough(text, tokens, score) {
  if (score <= 0) return false;
  const meaningful = meaningfulQueryTokens(tokens);
  if (meaningful.length === 0) return false;
  const distinct = distinctHits(text, meaningful);
  if (distinct >= 2) return true;
  if (distinct === 1) {
    const coverage = distinct / Math.max(1, meaningful.length);
    if (score >= 4 && (meaningful.length <= 3 || coverage >= 0.15)) return true;
  }
  // 短问句（如“她怕水吗”“她平时喝什么”）允许退回原 n-gram 门槛；
  // 长查询不退回，避免无关领域的长查询靠通用词/单字碰撞注入。
  if (meaningful.length <= 3) {
    const fallbackDistinct = distinctHits(text, tokens);
    if (fallbackDistinct >= 2) return true;
    return fallbackDistinct === 1 && score >= 8;
  }
  return false;
}

function entryText(entry) {
  return `${String(entry?.summary ?? '')}\n${String(entry?.content ?? '')}`;
}

function entryTime(entry) {
  return entry?.observedAt || entry?.createdAt || entry?.updatedAt || '';
}

function matchReasonsForEntry(entry, queryTokens, hints, phrase) {
  const reasons = [];
  const tags = entry?.tags ?? [];
  const summary = String(entry?.summary ?? '').toLowerCase();
  const content = String(entry?.content ?? '').toLowerCase();
  const tokens = queryTokens ?? [];
  for (const tag of tags) {
    const lower = String(tag).toLowerCase();
    if (lower && (tokens.includes(lower) || String(phrase ?? '').toLowerCase().includes(lower))) {
      reasons.push(`标签「${oneLine(tag, 16)}」`);
      break;
    }
  }
  const hitToken = tokens.find((token) => charLen(token) >= 2 && (summary.includes(token) || content.includes(token)));
  if (hitToken) reasons.push(`关键词「${oneLine(hitToken, 12)}」`);
  if (entry?.category) {
    const path = categoryPath(entry.category);
    if (path && tokens.some((token) => charLen(token) >= 2 && path.includes(token))) reasons.push(`分类「${path}」`);
  }
  const time = entryTime(entry);
  if (time && (hints.years.length > 0 || hints.months.length > 0)) {
    const year = String(time).slice(0, 4);
    const month = String(time).slice(5, 7);
    if (hints.years.includes(year) || hints.months.includes(month)) reasons.push(`时间「${dayKey(time)}」`);
  }
  if (hints.relative.length > 0) reasons.push(`时间线索「${hints.relative[0]}」`);
  return reasons;
}

/**
 * 生成候选集（未排序、未裁剪）。
 * @param {{
 *   query: {primary?:string, context?:string, tokens?:string[], contextTokens?:string[], historyIntent?:boolean, hints?:object},
 *   corpus: {summaryText?:string, entries?:Array, archived?:Array, memoir?:Array, core?:Array},
 *   options?: {minScore?:number, now?:number, historyBoost?:number, relatedDepth?:number}
 * }} input
 */
export function collectCandidates(input = {}) {
  const query = input.query ?? {};
  const corpus = input.corpus ?? {};
  const options = input.options ?? {};
  const primary = String(query.primary ?? '').trim();
  const tokens = meaningfulTokens(Array.isArray(query.tokens) && query.tokens.length > 0 ? query.tokens : tokenize(primary));
  const contextTokens = meaningfulTokens(Array.isArray(query.contextTokens) ? query.contextTokens : []);
  const hints = query.hints ?? extractTimeHints(primary);
  const minScore = Number(options.minScore ?? 2);
  const now = Number(options.now ?? Date.now());
  const historyIntent = query.historyIntent === true;
  const boost = Math.max(1, Number(options.historyBoost ?? 1.6));
  const phrase = primary;
  const candidates = [];

  // 1) 长期摘要小节
  const summaryText = String(corpus.summaryText ?? '').trim();
  if (summaryText) {
    for (const section of splitSections(summaryText)) {
      const text = `${section.title}\n${section.text}`;
      let score = scoreText(text, tokens, { headingBonus: 2 });
      if (score <= 0) continue;
      if (contextTokens.length > 0) score += 0.4 * scoreText(text, contextTokens);
      if (!strongEnough(text, tokens, score)) continue;
      candidates.push({
        source: 'summary',
        kind: 'section',
        id: `summary:${sha256(section.title).slice(0, 8)}`,
        title: section.title,
        summary: oneLine(section.text, 120),
        text: section.text,
        time: '',
        status: 'current',
        score,
        matched: ['长期摘要小节'],
        tags: [],
        category: '',
        related: [],
        bytes: byteLength(section.text),
      });
    }
  }

  // 2) 活跃记忆 + 3) 历史冷库
  for (const [list, source] of [[corpus.entries ?? [], 'active'], [corpus.archived ?? [], 'archive']]) {
    for (const entry of list) {
      if (!entry?.id) continue;
      let score = scoreEntry(entry, tokens, { phrase });
      if (score <= 0) {
        if (contextTokens.length === 0) continue;
        score = 0.4 * scoreEntry(entry, contextTokens, { phrase: '' });
        if (score <= 0) continue;
      } else if (contextTokens.length > 0) {
        score += 0.3 * scoreEntry(entry, contextTokens, { phrase: '' });
      }
      const status = classifyEntryStatus(entry, { now, source });
      if (!strongEnough(entryText(entry), tokens, score)) continue;
      score += STATUS_PENALTY[status] ?? 0;
      if (source === 'archive' && historyIntent) score *= boost;
      candidates.push({
        source,
        kind: 'entry',
        id: entry.id,
        title: oneLine(entry.summary || entry.content || entry.id, 60),
        summary: oneLine(entry.summary ?? '', 120),
        text: String(entry.content ?? ''),
        time: entryTime(entry),
        status,
        score,
        matched: matchReasonsForEntry(entry, tokens, hints, phrase),
        tags: entry.tags ?? [],
        category: entry.category ?? '',
        related: entry.related ?? [],
        entry,
        bytes: byteLength(entry.content ?? ''),
      });
    }
  }

  // 4) 共同回忆录
  for (const item of corpus.memoir ?? []) {
    if (!item?.id || (item.status === 'archived' && !historyIntent && query.includeArchivedMemoir !== true)) continue;
    const text = `${item.title ?? ''}\n${item.background ?? ''}\n${item.course ?? ''}\n${item.followup ?? ''}`;
    const exact = item.id === query.memoirId;
    let score = exact ? 1000 : scoreText(text, tokens, { headingBonus: 1 }) + Number(item.affect ?? 0) * 0.2;
    if (score <= 0 && contextTokens.length > 0) score = 0.4 * scoreText(text, contextTokens);
    if (score <= 0) continue;
    if (!exact && !strongEnough(text, tokens, score)) continue;
    if (historyIntent) score *= boost;
    candidates.push({
      source: 'memoir',
      kind: 'memoir',
      id: item.id,
      title: oneLine(item.title ?? '', 60),
      summary: oneLine(item.course || item.background || '', 120),
      text: [item.background, item.course, item.followup, item.quote].filter(Boolean).join('\n'),
      time: item.at ?? '',
      status: 'historical',
      score,
      matched: [exact ? '回忆 ID' : '共同回忆'],
      tags: item.related ?? [],
      category: item.category ?? '',
      related: item.related ?? [],
      item,
      bytes: byteLength(text),
    });
  }

  // 5) 浮动核心
  for (const item of corpus.core ?? []) {
    if (!item?.id) continue;
    const text = `${item.title ?? ''}\n${item.body ?? ''}`;
    let score = scoreText(text, tokens, { headingBonus: 2 });
    if (score <= 0 && contextTokens.length > 0) score = 0.4 * scoreText(text, contextTokens);
    if (score <= 0) continue;
    if (!strongEnough(text, tokens, score)) continue;
    candidates.push({
      source: 'core',
      kind: 'core',
      id: item.id,
      title: oneLine(item.title ?? '', 60),
      summary: oneLine(item.body ?? '', 120),
      text: String(item.body ?? ''),
      time: item.updatedAt ?? item.createdAt ?? '',
      status: 'current',
      score,
      matched: ['浮动核心'],
      tags: item.sources ?? [],
      category: '',
      related: item.sources ?? [],
      item,
      bytes: byteLength(item.body ?? ''),
    });
  }

  return candidates.filter((item) => item.score >= minScore);
}

function splitSections(text) {
  const source = String(text ?? '').trim();
  if (!source) return [];
  const lines = source.split('\n');
  const sections = [];
  let current = { title: '', lines: [] };
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (current.title || current.lines.some((item) => item.trim())) sections.push(current);
      current = { title: heading[1], lines: [] };
      continue;
    }
    current.lines.push(line);
  }
  if (current.title || current.lines.some((item) => item.trim())) sections.push(current);
  return sections
    .map((section) => ({ title: section.title || '未命名小节', text: section.lines.join('\n').trim() }))
    .filter((section) => section.text);
}

/**
 * 关联链追溯：沿 related / sources 找到相邻记忆，深度有上限，结果去重。
 * @param {Array<object>} candidates 已打分候选
 * @param {{entryIndex?:Map<string,object>, options?:object}} input
 */
/**
 * v2.3.0：按 source+id 从真实语料构造候选（供"向量单独入选"使用）。
 * 返回 null 表示来源不存在或被删除 —— 过期索引不得泄露已删除内容。
 */
export function resolveCandidate(input = {}) {
  const { source, id, corpus = {}, entryIndex = new Map(), now = Date.now() } = input;
  if (!id) return null;
  const contentHash = (text) => sha256(String(text ?? '')).slice(0, 32);
  const base = { id, score: 0, matched: ['语义相关'], tags: [], category: '', related: [], bytes: 0 };
  if (source === 'active' || source === 'archive') {
    const entry = source === 'active'
      ? (corpus.entries ?? []).find((item) => item.id === id)
      : ((corpus.archived ?? []).find((item) => item.id === id) ?? entryIndex.get(id));
    if (!entry) return null;
    const status = classifyEntryStatus(entry, { now, source });
    if (status === 'deleted') return null;
    return { ...base, source, kind: 'entry',
      title: oneLine(entry.summary || entry.content || entry.id, 60),
      summary: oneLine(entry.summary ?? '', 120), text: String(entry.content ?? ''),
      hash: contentHash(`${entry.summary ?? ''}\n${entry.content ?? ''}`.trim()),
      time: entryTime(entry), status, tags: entry.tags ?? [], category: entry.category ?? '',
      related: entry.related ?? [], entry, bytes: byteLength(entry.content ?? '') };
  }
  if (source === 'core') {
    const item = (corpus.core ?? []).find((row) => row.id === id);
    if (!item) return null;
    return { ...base, source: 'core', kind: 'core', title: oneLine(item.title ?? '', 60),
      summary: oneLine(item.body ?? '', 120), text: String(item.body ?? ''),
      hash: contentHash(`${item.title ?? ''}\n${item.body ?? ''}`.trim()),
      time: item.updatedAt ?? item.createdAt ?? '', status: 'current',
      tags: item.sources ?? [], related: item.sources ?? [], item, bytes: byteLength(item.body ?? '') };
  }
  if (source === 'memoir') {
    const item = corpus.memoirById ? corpus.memoirById.get(id) : (corpus.memoir ?? []).find((row) => row.id === id);
    if (!item || (item.status === 'archived' && !input.historyIntent && input.includeArchivedMemoir !== true)) return null;
    const text = [item.background, item.course, item.followup, item.quote].filter(Boolean).join('\n');
    return { ...base, source: 'memoir', kind: 'memoir', title: oneLine(item.title ?? '', 60),
      summary: oneLine(item.course || item.background || '', 120), text, time: item.at ?? '',
      hash: contentHash([item.title, item.background, item.course, item.followup, item.quote].filter(Boolean).join('\n')),
      status: 'historical', tags: item.related ?? [], category: item.category ?? '',
      related: item.related ?? [], item, bytes: byteLength(text) };
  }
  if (source === 'summary') {
    const section = splitSections(String(corpus.summaryText ?? '')).find((row) => 'summary:' + sha256(row.title).slice(0, 8) === id);
    if (!section) return null;
    return { ...base, source: 'summary', kind: 'section', title: section.title,
      summary: oneLine(section.text, 120), text: section.text, time: '', status: 'current',
      hash: contentHash(section.text),
      bytes: byteLength(section.text) };
  }
  return null;
}
export function expandRelated(candidates, input = {}) {
  const entryIndex = input.entryIndex instanceof Map ? input.entryIndex : new Map();
  const depth = Math.max(0, Number(input.options?.relatedDepth ?? 2));
  if (depth === 0 || entryIndex.size === 0) return [];
  const existing = new Set((candidates ?? []).map((item) => item.id));
  const seeds = [...(candidates ?? [])].sort((a, b) => b.score - a.score).slice(0, 8);
  const added = [];
  const seen = new Set();
  let frontier = seeds.map((item) => ({ item, level: 0 }));
  while (frontier.length > 0) {
    const next = [];
    for (const node of frontier) {
      if (node.level >= depth) continue;
      for (const linkedId of node.item.related ?? []) {
        if (!/^mem-[0-9a-f]{8}$/.test(String(linkedId))) continue;
        if (existing.has(linkedId) || seen.has(linkedId)) continue;
        const entry = entryIndex.get(linkedId);
        if (!entry) continue;
        seen.add(linkedId);
        const source = entry.__source === 'archive' ? 'archive' : 'related';
        const candidate = {
          source,
          kind: 'entry',
          id: entry.id,
          title: oneLine(entry.summary || entry.content || entry.id, 60),
          summary: oneLine(entry.summary ?? '', 120),
          text: String(entry.content ?? ''),
          time: entryTime(entry),
          status: classifyEntryStatus(entry, { source: entry.__source }),
          score: Math.max(1, node.item.score * (node.level === 0 ? 0.6 : 0.4)),
          matched: [`关联 ${node.item.id}`],
          tags: entry.tags ?? [],
          category: entry.category ?? '',
          related: entry.related ?? [],
          entry,
          bytes: byteLength(entry.content ?? ''),
        };
        added.push(candidate);
        next.push({ item: candidate, level: node.level + 1 });
      }
    }
    frontier = next;
  }
  return added;
}

/**
 * 过滤：删除/遗忘内容、状态不允许的、重复内容。
 * @returns {{kept:Array, dropped:Array<{id:string, reason:string}>}}
 */
export function filterCandidates(candidates, options = {}) {
  const forbiddenSketches = options.forbiddenSketches ?? [];
  const threshold = Number(options.forgetSimilarityThreshold ?? 0.55);
  const historyIntent = options.historyIntent === true;
  const allowSuperseded = options.allowSuperseded === true;
  const kept = [];
  const dropped = [];
  const seenIds = new Set();
  const keptSketches = [];
  const sorted = [...(candidates ?? [])].sort((a, b) => b.score - a.score);
  for (const item of sorted) {
    const key = `${item.source}:${item.id}`;
    if (seenIds.has(key)) { dropped.push({ id: item.id, reason: 'duplicate-id' }); continue; }
    if (!statusAllowed(item.status, { historyIntent, allowSuperseded })) {
      dropped.push({ id: item.id, reason: `status:${item.status}` });
      continue;
    }
    const itemSketch = bigramSketch(item.text);
    if (forbiddenSketches.length > 0) {
      const blocked = forbiddenSketches.some((forbidden) => sketchOverlap(itemSketch, forbidden) >= threshold);
      if (blocked) { dropped.push({ id: item.id, reason: 'deleted-or-forgotten' }); continue; }
    }
    let duplicateOf = '';
    for (const keptSketch of keptSketches) {
      if (sketchOverlap(itemSketch, keptSketch.sketch) >= 0.85) { duplicateOf = keptSketch.id; break; }
    }
    if (duplicateOf) { dropped.push({ id: item.id, reason: `near-duplicate:${duplicateOf}` }); continue; }
    seenIds.add(key);
    keptSketches.push({ id: item.id, sketch: itemSketch });
    kept.push(item);
  }
  return { kept, dropped };
}

/**
 * 渲染注入文本。逐条累加，超出字节/token 预算时先裁剪该条正文，再不行就跳过。
 * @returns {{text:string, bytes:number, tokens:number, used:Array, clipped:number, skipped:number}}
 */
export function renderRecallText(items, options = {}) {
  const maxBytes = Math.max(0, Number(options.maxBytes ?? 24000));
  const maxTokens = Math.max(0, Number(options.maxTokens ?? 6000));
  const detailChars = Math.max(80, Number(options.detailChars ?? 420));
  const maxItems = Math.max(1, Number(options.maxItems ?? 12));
  if (!Array.isArray(items) || items.length === 0) {
    return { text: '', bytes: 0, tokens: 0, used: [], clipped: 0, skipped: 0 };
  }

  const header = [
    '<system-reminder>',
    RECALL_HEADER,
    '',
    '以下是按当前对话自动检索到的**详细记忆片段**（不是完整记忆库，也不是初始索引的重复）。',
    '需要原文或更早的细节：`memory_search`（活跃记忆，returns 全文）／`memory_lookup`（全库，含冷库与回忆录）／`memory_recall`（只翻冷库）。',
    '「历史事实」与「模型推测」不等于当前事实；与用户当前说法冲突时以当前说法为准。',
  ].join('\n');
  const footer = (count, stats) => [
    '',
    `（本次召回 ${count} 条 · 候选 ${stats.candidates ?? 0} 条 · 来源：${stats.sourceLine ?? ''}）`,
    '</system-reminder>',
  ].join('\n');

  const stats = options.stats ?? {};
  const used = [];
  let text = header;
  let clipped = 0;
  let skipped = 0;
  for (const item of items.slice(0, maxItems)) {
    const label = `${SOURCE_LABEL[item.source] ?? item.source}${item.title ? ` · ${oneLine(item.title, 40)}` : ''}`;
    const stamp = item.time ? ` · ${dayKey(item.time)}` : '';
    const status = (STATUS_LABEL[item.status] ?? item.status)
      + (item.source === 'memoir' && item.item?.status === 'archived' ? ' · 已归档' : '');
    const matched = (item.matched ?? []).slice(0, 3).join('、');
    const build = (chars) => {
      const body = truncateChars(item.text || item.summary || '', chars);
      const lines = [
        '',
        `### ${item.id} ｜ ${label}${stamp} ｜ ${status}`,
        body ? body : oneLine(item.summary ?? '', 120),
        matched ? `匹配依据：${matched}` : '',
      ].filter(Boolean);
      return lines.join('\n');
    };
    let chars = detailChars;
    let block = build(chars);
    let candidateText = `${text}${block}${footer(used.length + 1, stats)}`;
    while ((byteLength(candidateText) > maxBytes || estimateTokens(candidateText) > maxTokens) && chars > 60) {
      chars = Math.max(60, Math.floor(chars / 2));
      block = build(chars);
      candidateText = `${text}${block}${footer(used.length + 1, stats)}`;
      clipped += 1;
    }
    if (byteLength(candidateText) > maxBytes || estimateTokens(candidateText) > maxTokens) {
      if (used.length === 0) {
        // 单条就装不下：裁剪到能装下的长度，保证至少有一条可用。
        const room = Math.max(40, Math.floor((maxBytes - byteLength(text) - 200) / 2));
        block = build(Math.max(40, room));
        candidateText = `${text}${block}${footer(1, stats)}`;
        if (byteLength(candidateText) > maxBytes || estimateTokens(candidateText) > maxTokens) { skipped += 1; continue; }
      } else {
        skipped += 1;
        continue;
      }
    }
    text = `${text}${block}`;
    used.push({ id: item.id, source: item.source, score: item.score, status: item.status, chars });
  }
  const tail = footer(used.length, stats);
  const finalText = `${text}${tail}`;
  return {
    text: used.length > 0 ? finalText : '',
    bytes: byteLength(finalText),
    tokens: estimateTokens(finalText),
    used,
    clipped,
    skipped,
  };
}

function truncateChars(text, maxChars) {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

/**
 * 工具（memory_lookup）用的结果渲染：编号 + 来源 + ID + 时间 + 状态 + 匹配依据 + 正文摘录。
 * 与自动召回共用同一套候选与过滤，但排版更适合模型逐条阅读。
 */
export function renderUnifiedToolResult(items, options = {}) {
  const maxBytes = Math.max(0, Number(options.maxBytes ?? 24000));
  const maxTokens = Math.max(0, Number(options.maxTokens ?? 6000));
  const detailChars = Math.max(80, Number(options.detailChars ?? 520));
  const stats = options.stats ?? {};
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return { text: '', bytes: 0, tokens: 0, used: [] };

  const head = [
    `【统一检索】候选 ${stats.candidates ?? list.length} 条 · 命中 ${list.length} 条 · 关联追溯 ${stats.relatedAdded ?? 0} 条`,
    '（来源标签：长期摘要 / 活跃记忆 / 历史冷库 / 共同回忆 / 浮动核心 / 关联记忆；读取冷库不会恢复条目）',
  ].join('\n');

  const used = [];
  let text = head;
  let index = 0;
  for (const item of list) {
    index += 1;
    const label = SOURCE_LABEL[item.source] ?? item.source;
    const stamp = item.time ? ` · ${dayKey(item.time)}` : '';
    const status = (STATUS_LABEL[item.status] ?? item.status)
      + (item.source === 'memoir' && item.item?.status === 'archived' ? ' · 已归档' : '');
    const matched = (item.matched ?? []).slice(0, 3).join('、');
    const build = (chars) => [
      '',
      `${index}. ${item.id} ｜ ${label} · ${oneLine(item.title ?? '', 40)}${stamp} ｜ ${status} ｜ 相关度 ${Math.round(Number(item.score) || 0)}`,
      `   ${truncateChars(item.text || item.summary || '', chars)}`,
      matched ? `   匹配依据：${matched}` : '',
      item.source === 'memoir' ? `   查看完整回忆：memory_memoir get ${item.id}` : `   需要更长原文：memory_search（活跃）或 memory_recall（冷库）按 ID ${item.id} 读取`,
    ].filter(Boolean).join('\n');
    let chars = detailChars;
    let block = build(chars);
    while ((byteLength(text + block) > maxBytes || estimateTokens(text + block) > maxTokens) && chars > 80) {
      chars = Math.max(80, Math.floor(chars / 2));
      block = build(chars);
    }
    if (byteLength(text + block) > maxBytes || estimateTokens(text + block) > maxTokens) break;
    text += block;
    used.push({ id: item.id, source: item.source, score: item.score, status: item.status });
  }
  return { text, bytes: byteLength(text), tokens: estimateTokens(text), used };
}

/**
 * 一站式检索：候选 → 关联追溯 → 过滤去重 → 排序裁剪 → 渲染。
 * @returns {{items:Array, dropped:Array, stats:object, render:object}}
 */
export function searchUnified(input = {}) {
  const options = input.options ?? {};
  const started = Date.now();
  const candidatesMax = Math.max(1, Number(options.candidatesMax ?? 30));
  const injectMax = Math.max(1, Number(options.injectMax ?? 12));
  const collected = collectCandidates(input);
  const bySource = collected.reduce((acc, item) => {
    acc[item.source] = (acc[item.source] ?? 0) + 1;
    return acc;
  }, {});

  const entryIndex = new Map();
  for (const entry of input.corpus?.entries ?? []) entryIndex.set(entry.id, { ...entry, __source: 'active' });
  for (const entry of input.corpus?.archived ?? []) if (!entryIndex.has(entry.id)) entryIndex.set(entry.id, { ...entry, __source: 'archive' });

  // v2.3.0：关键词 × 向量 融合（两路独立召回，向量不依赖关键词结果）。
  const vectorHits = options.vectorHits instanceof Map ? options.vectorHits : null;
  let fusedStats = null;
  let base = collected;
  if (vectorHits && vectorHits.size >= 0 && options.vectorFusion !== false) {
    const fused = fuseCandidates({
      candidates: collected,
      vectorHits,
      historyIntent: input.query?.historyIntent === true,
      options: options.fusion ?? {},
      resolve: (source, id) => resolveCandidate({ source, id, corpus: input.corpus, entryIndex, now: Number(options.now ?? Date.now()), includeArchivedMemoir: input.query?.includeArchivedMemoir, historyIntent: input.query?.historyIntent === true }),
    });
    base = fused.candidates;
    fusedStats = fused.stats;
  }

  const linked = expandRelated(base, { entryIndex, options });
  const merged = [...base, ...linked];
  const filtered = filterCandidates(merged, {
    forbiddenSketches: options.forbiddenSketches ?? [],
    forgetSimilarityThreshold: options.forgetSimilarityThreshold,
    historyIntent: input.query?.historyIntent === true,
    allowSuperseded: options.allowSuperseded === true,
  });

  const ranked = filtered.kept
    .sort((a, b) => b.score - a.score || String(b.time).localeCompare(String(a.time)))
    .slice(0, candidatesMax);
  const selected = ranked.slice(0, injectMax);

  const sourceLine = UNIFIED_SOURCES
    .map((source) => `${SOURCE_LABEL[source]}${selected.filter((item) => item.source === source || (source === 'related' && item.source === 'related')).length}`)
    .filter((line) => !line.endsWith('0'))
    .join(' ');

  const stats = {
    durationMs: Date.now() - started,
    candidates: merged.length,
    candidatesBySource: bySource,
    relatedAdded: linked.length,
    matched: filtered.kept.length,
    kept: ranked.length,
    selected: selected.length,
    dropped: filtered.dropped.length,
    droppedReasons: filtered.dropped.reduce((acc, item) => {
      const key = String(item.reason).split(':')[0];
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
    archiveSelected: selected.filter((item) => item.source === 'archive').length,
    sourceLine,
    matchTypes: [...new Set(selected.flatMap((item) => (item.matched ?? []).map((text) => String(text).split('「')[0])))],
    topScore: selected[0]?.score ?? 0,
    fusion: fusedStats,
  };

  const render = renderRecallText(selected, {
    maxBytes: options.maxBytes,
    maxTokens: options.maxTokens,
    maxItems: injectMax,
    stats,
  });

  return { items: selected, dropped: filtered.dropped, stats, render };
}
