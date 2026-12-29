/**
 * 相关性召回（v2.1）。
 *
 * 记忆存储可以很丰富，但注入必须按当前对话相关性选择：
 * 长期摘要按小节、短期记忆按条目、共同回忆按条目分别打分，只把命中的部分
 * 拼成一条“相关记忆”小节。没有相关命中时不注入，避免每次请求无差别灌入全部记忆。
 *
 * 纯函数模块：不读写文件。
 * @module dsh-memory-feiyu/retrieval
 */
import { tokenize } from './search.js';
import { byteLength, estimateTokens, oneLine, sha256 } from './text.js';
import { displayTime } from './feiyu.js';
import { categoryPath } from './taxonomy.js';

export const RETRIEVAL_HEADER = '## 相关记忆（按当前对话召回）';
export const RECALL_SOURCE_KIND = 'feiyu-memory-recall';

/**
 * v2.2：构造召回查询。
 *
 * 权重与防自我强化：
 * - 当前用户消息 = primary（权重最高）；
 * - 近期双方对话 = context（助手发言按更低权重，只用于理解指代与话题延续）；
 * - 系统提示词、工具输出、历史注入的记忆/召回小节、开发指令一律排除，
 *   避免"上一次注入的记忆"被当成新的用户提问反复检索、自我强化。
 *
 * @param {Array<object>} messages deriveMessages() 的输出
 * @param {{contextTurns?:number, maxChars?:number, contextChars?:number, excludeKind?:string[]}} options
 */
export function buildRecallQuery(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const contextTurns = Math.max(0, Math.min(20, Number(options.contextTurns ?? 6)));
  const maxChars = Math.max(80, Number(options.maxChars ?? 2400));
  const contextChars = Math.max(80, Number(options.contextChars ?? 1600));
  const exclude = new Set([
    'feiyu-memory',
    RECALL_SOURCE_KIND,
    'feiyu-memory-digest',
    'system',
    'tool',
    ...(Array.isArray(options.excludeKind) ? options.excludeKind : []),
  ].filter(Boolean));

  const textOf = (message) => {
    const parts = Array.isArray(message?.content) ? message.content : [];
    return parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim();
  };
  const isInjected = (message) => {
    const kind = message?.source?.kind;
    if (!kind) return false;
    return exclude.has(kind) || /^feiyu-/.test(String(kind));
  };
  const isRealUser = (message) => {
    if (message?.role !== 'user') return false;
    if (isInjected(message)) return false;
    const kind = message?.source?.kind;
    // 真实用户消息的 source.kind 通常是 'user' 或缺失；其他来源（系统/开发/工具）一律不算用户提问。
    if (kind && kind !== 'user') return false;
    return textOf(message).length > 0;
  };

  const users = [];
  const assistants = [];
  for (let index = list.length - 1; index >= 0 && users.length <= contextTurns; index -= 1) {
    const message = list[index];
    if (!message) continue;
    if (message.role === 'system' || message.role === 'tool') continue;
    if (isInjected(message)) continue;
    const text = textOf(message);
    if (!text) continue;
    if (isRealUser(message)) users.push({ index, text: text.slice(-maxChars) });
    else if (message.role === 'assistant') assistants.push({ index, text: text.slice(-contextChars) });
  }

  const primary = users.length > 0 ? users[0].text : '';
  const earlierUsers = users.slice(1, contextTurns + 1);
  const contextParts = [];
  // 助手发言只在"比主提问更早"的范围内作为上下文使用（避免拿上一条回答反过来定义问题）。
  for (const item of assistants) {
    if (users.length > 0 && item.index > users[0].index) continue;
    contextParts.push(`助手：${item.text}`);
  }
  for (const item of earlierUsers) contextParts.push(`用户：${item.text}`);
  const context = contextParts.join('\n').slice(-contextChars * 2);

  const intent = detectHistoryIntent(primary, context);
  return {
    primary,
    context,
    text: primary,
    tokens: tokenize(primary),
    contextTokens: tokenize(context),
    historyIntent: intent.history,
    reasons: intent.reasons,
    userMessages: users.length,
    contextMessages: contextParts.length,
    contextTurns,
  };
}

/** 历史意图判断：明确提到过去/共同经历/旧约定时提高历史来源的权重。 */
const STRONG_HISTORY_WORDS = [
  '还记得', '记不记得', '记得吗', '上次', '上回', '那次', '那时候', '当年', '以前', '之前',
  '曾经', '过去', '小时候', '去年', '前年', '上个月', '上周', '前几天', '当时',
];
const MEMORY_NOUNS = ['约定', '说好', '答应', '承诺', '那次', '故事', '经历', '事情', '事'];
const TIME_WORDS = ['昨天', '前天', '上周', '上个月', '去年', '前年', '最近', '那次', '当时', '后来'];

/**
 * @param {string} primary
 * @param {string} context
 * @returns {{history:boolean, reasons:string[]}}
 */
export function detectHistoryIntent(primary, context = '') {
  const text = String(primary ?? '');
  const reasons = [];
  for (const word of STRONG_HISTORY_WORDS) {
    if (text.includes(word)) reasons.push(`明确历史词「${word}」`);
  }
  // 弱信号：又/原来/后来 只有在同时出现时间词或记忆名词时才算历史意图。
  for (const weak of ['又', '原来', '后来', '早就']) {
    if (!text.includes(weak)) continue;
    if (TIME_WORDS.some((word) => text.includes(word)) || MEMORY_NOUNS.some((word) => text.includes(word))) {
      reasons.push(`语境历史词「${weak}」`);
    }
  }
  // 指代延续：主提问很短且有"这个/那件事/他们"等指代，且上下文里出现过历史词。
  if (reasons.length === 0 && Array.from(text).length <= 12 && /(这个|那件|那次|他们|她说的|刚才说的)/.test(text)) {
    if (STRONG_HISTORY_WORDS.some((word) => String(context ?? '').includes(word))) reasons.push('上下文延续历史话题');
  }
  return { history: reasons.length > 0, reasons: [...new Set(reasons)] };
}

/** 取最近若干轮用户原话作为检索上下文；记忆快照本身不参与。 */
export function recentQueryText(messages, options = {}) {
  const maxTurns = Math.max(1, Number(options.maxTurns ?? 3));
  const maxChars = Math.max(80, Number(options.maxChars ?? 2400));
  const rawExclude = options.excludeKind ?? 'feiyu-memory';
  const exclude = new Set(Array.isArray(rawExclude) ? rawExclude : [rawExclude]);
  const chunks = [];
  for (let index = (messages ?? []).length - 1; index >= 0 && chunks.length < maxTurns; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    if (exclude.has(message?.source?.kind)) continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim();
    if (!text) continue;
    chunks.push(text);
  }
  return chunks.join('\n').slice(-maxChars);
}

/**
 * 把长期摘要按 `##` 小节切开；没有小节标题时退回按空行段落切。
 * @param {string} text
 * @returns {Array<{title:string, text:string}>}
 */
export function splitSummarySections(text) {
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
  const built = sections
    .map((section) => ({
      title: section.title || '（未命名小节）',
      text: section.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    }))
    .filter((section) => section.text);
  if (built.length > 1) return built;
  // 没有多个小节时按段落切，避免整篇摘要只能整块命中或整块丢弃。
  const paragraphs = source.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  if (paragraphs.length <= 1) return built;
  return paragraphs.map((paragraph, index) => ({ title: `段落 ${index + 1}`, text: paragraph }));
}

/** 打分：查询词命中次数 / 不同词命中数，标题命中额外加权。 */
export function scoreText(text, queryTokens, options = {}) {
  const tokens = Array.isArray(queryTokens) ? queryTokens : [];
  if (tokens.length === 0) return 0;
  const haystack = String(text ?? '').toLowerCase();
  if (!haystack) return 0;
  let matches = 0;
  let distinct = 0;
  for (const token of tokens) {
    const needle = String(token).toLowerCase();
    if (!needle) continue;
    let hits = 0;
    let at = haystack.indexOf(needle);
    while (at !== -1 && hits < 6) {
      hits += 1;
      at = haystack.indexOf(needle, at + needle.length);
    }
    if (hits > 0) { matches += hits; distinct += 1; }
  }
  if (distinct === 0) return 0;
  const headingBonus = Number(options.headingBonus ?? 0);
  return Number((distinct * 2 + matches + headingBonus).toFixed(3));
}

/** 选择相关的小节。 */
export function selectRelevantSections(summaryText, queryText, options = {}) {
  const tokens = tokenize(queryText);
  const minScore = Number(options.minScore ?? 2);
  const topK = Math.max(1, Number(options.topK ?? 4));
  const sections = splitSummarySections(summaryText)
    .map((section) => ({
      ...section,
      score: scoreText(`${section.title}\n${section.text}`, tokens, { headingBonus: 2 }),
    }))
    .filter((section) => section.score >= minScore)
    .sort((a, b) => b.score - a.score);
  return { sections: sections.slice(0, topK), tokens };
}

/** 选择相关短期记忆条目。 */
export function selectRelevantEntries(entries, queryText, options = {}) {
  const tokens = tokenize(queryText);
  const minScore = Number(options.minScore ?? 2);
  const topK = Math.max(1, Number(options.topK ?? 6));
  const scored = (entries ?? [])
    .map((entry) => ({
      entry,
      score: scoreText(`${entry.summary ?? ''}\n${(entry.tags ?? []).join(' ')}\n${entry.content ?? ''}`, tokens),
    }))
    .filter((item) => item.score >= minScore)
    .sort((a, b) => b.score - a.score || String(a.entry.id).localeCompare(String(b.entry.id)));
  return scored.slice(0, topK);
}

/** 选择相关共同回忆条目。 */
export function selectRelevantMemoir(items, queryText, options = {}) {
  const tokens = tokenize(queryText);
  const minScore = Number(options.minScore ?? 2);
  const topK = Math.max(1, Number(options.topK ?? 3));
  const scored = (items ?? [])
    .map((item) => ({
      item,
      score: scoreText(`${item.title ?? ''}\n${item.background ?? ''}\n${item.course ?? ''}\n${item.followup ?? ''}`, tokens, { headingBonus: 1 })
        + Number(item.affect ?? 0) * 0.2,
    }))
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

/**
 * 生成“相关记忆”注入文本。
 * 结构变化（命中哪些记忆）决定哈希，因此内容不变时不会重复注入。
 */
export function buildRetrievalInjection(input = {}) {
  const queryText = String(input.queryText ?? '').trim();
  if (!queryText) return { skip: 'no-query', text: '', hash: '' };
  const maxBytes = Math.max(0, Number(input.maxBytes ?? 3000));
  const maxTokens = Math.max(0, Number(input.maxTokens ?? 1500));
  const minScore = Number(input.minScore ?? 2);
  const topK = Math.max(1, Number(input.topK ?? 6));
  const sections = selectRelevantSections(input.summaryText, queryText, { minScore, topK: Math.min(4, topK) }).sections;
  const entries = selectRelevantEntries(input.entries, queryText, { minScore, topK }).map((item) => item.entry);
  const memoir = input.memoirEnabled === false
    ? []
    : selectRelevantMemoir(input.memoir, queryText, { minScore, topK: Math.min(3, topK) }).map((item) => item.item);
  if (sections.length === 0 && entries.length === 0 && memoir.length === 0) {
    return { skip: 'no-match', text: '', hash: '' };
  }

  const blocks = [];
  for (const section of sections) {
    blocks.push(`### 长期记忆 · ${section.title}\n${section.text}`);
  }
  if (memoir.length > 0) {
    const lines = memoir.map((item) => `- ${String(item.at ?? '').slice(0, 10)} · ${oneLine(item.title ?? '', 60)}${item.category ? ` · ${categoryPath(item.category)}` : ''}\n  ${oneLine(item.course || item.background || '', 200)}`);
    blocks.push(`### 共同回忆（相关）\n${lines.join('\n')}`);
  }
  if (entries.length > 0) {
    const lines = entries.map((entry) => `- ${entry.id} · ${displayTime(entry.createdAt)} · ${(entry.tags ?? []).join(', ') || '无标签'} · ${oneLine(entry.summary ?? '', 90)}${entry.category ? ` · ${categoryPath(entry.category)}` : ''}`);
    blocks.push(`### 短期记忆（相关条目）\n${lines.join('\n')}`);
  }

  const header = [
    '<system-reminder>',
    RETRIEVAL_HEADER,
    '',
    '这一节只包含与当前对话相关的记忆片段，不是完整记忆库；需要细节时用 `memory_search` 读取原文，需要过去的事用 `memory_recall`。',
  ].join('\n');
  const footer = '\n</system-reminder>';
  let body = `${header}\n\n${blocks.join('\n\n')}${footer}`;
  let clipped = false;
  if (maxBytes > 0 && byteLength(body) > maxBytes) {
    const keep = [];
    for (const block of blocks) {
      const candidate = `${header}\n\n${[...keep, block].join('\n\n')}${footer}`;
      if (byteLength(candidate) > maxBytes || estimateTokens(candidate) > maxTokens) { clipped = true; continue; }
      keep.push(block);
    }
    body = keep.length > 0 ? `${header}\n\n${keep.join('\n\n')}${footer}` : '';
  }
  if (!body) return { skip: 'over-budget', text: '', hash: '' };
  return {
    text: body,
    hash: sha256(body),
    sections: sections.map((section) => section.title),
    entryIds: entries.map((entry) => entry.id),
    memoirIds: memoir.map((item) => item.id),
    clipped,
    bytes: byteLength(body),
    tokens: estimateTokens(body),
  };
}
