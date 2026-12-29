/**
 * 记忆索引、上下文预算和新会话注入快照。
 * 快照只由文件内容和固定配置生成，不含生成时间、随机数或进程内状态。
 * @module dsh-memory-feiyu/injection
 */
import { DEFAULT_CONFIG, resolveContextBudget } from './config.js';
import { compareEntriesAsc, contentFingerprint, renderEntry } from './store.js';
import { estimateTokens, byteLength, fitTextToBudget, oneLine, sha256 } from './text.js';
import { displayTime } from './feiyu.js';
import { selectCoreForInjection } from './core.js';

export const MEMORY_SOURCE_KIND = 'feiyu-memory';
export const INDEX_HEADER = '## 短期记忆索引';
export const CORE_SECTION_HEADER = '## 浮动核心记忆';

export const INDEX_RULES = [
  '## 索引使用规则',
  '',
  '1. 长期记忆是 AI 综合出的用户认知；短期记忆索引只是**概述目录**，不是全文，也不能代替原文。',
  '2. 涉及具体事件、时间、原因、原话、人物关系、偏好变化时，必须查阅详细记忆：`memory_search`（活跃层原文）或 `memory_lookup`（全库：摘要/活跃/冷库/回忆录/核心/关联链）。',
  '3. 用户提到「还记得/上次/以前/之前/又/那天/当时」这类表达时，先判断是否在问过去的事；是就检索，别拿概述和印象硬答。',
  '4. 检索已知信息不足时继续查（换关键词、换来源、走关联），不能凭空补全历史；本回合已经拿到足够信息就不要重复调用。',
  '5. 活跃层没有结果时，检查冷库（`memory_lookup scope=archive` 或 `memory_recall`）与共同回忆录；读取冷库不等于恢复，不会把条目搬回活跃记忆。',
  '6. 引用记忆时保留原始记忆 ID（`mem-xxxxxxxx` / `mm-xxxxxxxx` / `fc-xxxxxxxx`），不得改写或截断。',
  '7. 状态要分清：当前有效 / 历史事实 / 已被替代 / 已过期 / 模型推测。历史与推测不等于现在的结论；过期或被替代的内容只在确有历史脉络需要时使用，并说明它是旧的。',
  '8. 已删除与已遗忘的内容不会出现在检索结果里；找不到可靠依据时如实说明，不要编造过去。',
  '9. 密码、令牌、密钥等秘密信息不进入记忆。固定人设来自 `AGENTS.md` / `PERSONA.md`，不属于聊天记忆，不参与摘要压缩。',
  '10. 记忆与当前对话冲突时，以用户最新指示和当前事实为准。浮动核心是 AI 自己维护的当前重点（10 条以内），不是事实来源；引用其结论前先核对原文。',
].join('\n');

function sanitizeFrame(text) {
  return String(text ?? '').replaceAll('</system-reminder>', '&lt;/system-reminder&gt;');
}

/** 单条索引行。ID 永远完整输出，只有概述可能被压成一行。 */
export function formatIndexLine(entry) {
  const tags = entry.tags && entry.tags.length > 0 ? entry.tags.join(', ') : '无标签';
  const summary = oneLine(entry.summary, 80) || '（无概述）';
  return `- ${entry.id} · ${displayTime(entry.createdAt)} · ${tags} · ${sanitizeFrame(summary)}`;
}

function fits(text, maxBytes, maxTokens) {
  return byteLength(text) <= maxBytes && estimateTokens(text) <= maxTokens;
}

/**
 * 渲染活动记忆索引。超出预算时按完整行截断，并显示省略数量。
 * @param {Array<object>} entries
 * @param {{maxBytes?:number,maxTokens?:number}} options
 */
export function renderIndex(entries, options = {}) {
  const maxBytes = Math.max(0, options.maxBytes ?? 40960);
  const maxTokens = Math.max(0, options.maxTokens ?? 12000);
  const sorted = [...entries].sort(compareEntriesAsc);
  if (maxBytes === 0 || maxTokens === 0) {
    return {
      text: `${INDEX_HEADER}\n（索引预算为 0，未注入条目）`,
      total: sorted.length,
      shown: 0,
      omitted: sorted.length,
      entryIds: [],
      bytes: byteLength(`${INDEX_HEADER}\n（索引预算为 0，未注入条目）`),
      tokens: 0,
    };
  }
  if (sorted.length === 0) {
    const text = `${INDEX_HEADER}\n（暂无活动记忆）`;
    return { text, total: 0, shown: 0, omitted: 0, entryIds: [], bytes: byteLength(text), tokens: estimateTokens(text) };
  }

  const lines = sorted.map(formatIndexLine);
  const all = `${INDEX_HEADER}\n${lines.join('\n')}`;
  if (fits(all, maxBytes, maxTokens)) {
    return {
      text: all,
      total: sorted.length,
      shown: sorted.length,
      omitted: 0,
      entryIds: sorted.map((entry) => entry.id),
      bytes: byteLength(all),
      tokens: estimateTokens(all),
    };
  }

  const withOmitted = (shown) => {
    const omitted = sorted.length - shown;
    // v2.1 修复：超出预算时保留**最新**的条目（lines 已按 createdAt 升序）。
    // 旧实现保留最旧的 N 条，导致新记忆（尤其是回溯写入的条目）在索引里永远不可见。
    const body = shown > 0 ? lines.slice(sorted.length - shown).join('\n') : '';
    const footer = omitted > 0 ? `（省略 ${omitted} 条较早的记忆，使用 memory_search 检索）` : '';
    const text = [INDEX_HEADER, body, footer].filter((part) => part !== '').join('\n');
    return { text, omitted, shown };
  };

  let low = 0;
  let high = sorted.length;
  let best = withOmitted(0);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = withOmitted(mid);
    if (fits(candidate.text, maxBytes, maxTokens)) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return {
    text: best.text,
    total: sorted.length,
    shown: best.shown,
    omitted: best.omitted,
    entryIds: sorted.slice(Math.max(0, sorted.length - best.shown)).map((entry) => entry.id),
    bytes: byteLength(best.text),
    tokens: estimateTokens(best.text),
  };
}

function introText(config) {
  return [
    '<system-reminder>',
    '## 长期记忆快照（私人工作区）',
    '',
    `本快照由 dsh-memory-feiyu 提供，只在 \`${config.privateWorkspace ?? ''}\` 工作区生效。记忆未变化时不会重复注入；记忆更新后会追加新的稳定快照。`,
    '**本消息是截至当前的最新完整快照。同一来源的更早消息都是历史快照，可能包含已被删除或已被更正的旧内容；如与最新快照冲突，以本消息为准。**',
    '长会话中完整快照可能被精简更新替代；涉及具体事实时仍应调用 `memory_search` 读取短期记忆原文。',
    '固定人设不在此快照中，详见 `AGENTS.md` 与 `PERSONA.md`。',
  ].join('\n');
}

/**
 * 生成新会话第一轮使用的记忆快照。
 * 预算优先级：全局摘要（保留 2000B）→ 工作区摘要 → 索引。
 * @param {{
 *   globalSummary?: string,
 *   workspaceSummary?: string,
 *   entries?: Array<object>,
 *   contextWindow?: number,
 *   config?: Record<string, unknown>
 * }} input
 */
export function buildSnapshot(input = {}) {
  const config = { ...DEFAULT_CONFIG, ...(input.config ?? {}) };
  const budget = resolveContextBudget(input.contextWindow, config);
  const totalBytes = Math.max(0, budget.bytes);
  const totalTokens = Math.max(0, budget.tokens);
  const globalSummary = sanitizeFrame(String(input.globalSummary ?? '').trim());
  const workspaceSummary = sanitizeFrame(String(input.workspaceSummary ?? '').trim());
  const entries = Array.isArray(input.entries) ? input.entries : [];

  const unlimited = (value) => !(Number(value) > 0);
  const intro = introText(config);
  const tail = `\n\n${INDEX_RULES}\n</system-reminder>`;
  // 首次快照必须完整覆盖当前长期记忆正文。旧 scopeMaxBytes / maxBytes 只作为历史配置保留，
  // 不再把长期摘要切到 12KB/14KB；这里只按模型上下文预算保留必要安全余量。
  const summaryPool = Math.max(0, totalBytes - byteLength(intro) - byteLength(tail) - 300);
  const globalSectionBudget = unlimited(config.globalMaxBytes)
    ? summaryPool
    : Math.min(config.globalMaxBytes, summaryPool);
  const globalText = globalSummary
    ? fitTextToBudget(globalSummary, {
      maxBytes: Math.max(0, globalSectionBudget - 32),
      maxTokens: Math.max(1, totalTokens),
      suffix: '\n（全局摘要因预算截断）',
    })
    : '';
  const globalSection = `## 全局摘要\n${globalText || '（暂无全局摘要）'}`;

  const workspaceBudget = Math.max(0, summaryPool - byteLength(globalSection) - 4);
  const workspaceText = workspaceSummary
    ? fitTextToBudget(workspaceSummary, {
      maxBytes: Math.max(0, workspaceBudget - 32),
      maxTokens: Math.max(1, totalTokens),
      suffix: '\n（长期记忆因模型上下文预算截断）',
    })
    : '';
  const workspaceSection = `## 长期记忆\n${workspaceText || '（暂无长期记忆）'}`;

  const head = `${intro}\n\n${globalSection}\n\n${workspaceSection}\n\n`;

  // v2.0：浮动核心记忆。它是 AI 自己维护的重点，不是事实来源；
  // 与长期记忆重复的条目在注入时跳过，预算是独立上限。
  const coreItems = Array.isArray(input.coreItems) ? input.coreItems : [];
  let coreBudgetBytes = config.coreEnabled === false || coreItems.length === 0
    ? 0
    : unlimited(config.coreMaxBytes)
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.min(config.coreMaxBytes, totalBytes - byteLength(head) - byteLength(tail) - 400));
  const renderCore = (budgetBytes) => {
    if (budgetBytes <= 0) return { text: '', items: [], skipped: [], total: coreItems.length };
    return selectCoreForInjection(coreItems, {
      maxBytes: budgetBytes,
      maxTokens: Math.max(1, totalTokens),
      longTermText: workspaceSummary,
      overlapThreshold: config.coreOverlapThreshold,
    });
  };
  let core = renderCore(coreBudgetBytes);
  const coreSection = core.text ? `${CORE_SECTION_HEADER}\n${core.text}\n\n` : '';

  const fixedTokens = estimateTokens(head) + estimateTokens(coreSection) + estimateTokens(tail);
  const indexEnabled = config.injectIndex !== false;
  let indexBudgetBytes = !indexEnabled ? 0
    : unlimited(config.indexMaxBytes) ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.min(config.indexMaxBytes, totalBytes - byteLength(head) - byteLength(coreSection) - byteLength(tail)));
  let indexBudgetTokens = !indexEnabled ? 0
    : unlimited(config.indexMaxTokens) ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.min(config.indexMaxTokens, totalTokens - fixedTokens));
  let index = renderIndex(config.injectIndex ? entries : [], {
    maxBytes: indexBudgetBytes,
    maxTokens: indexBudgetTokens,
  });
  let text = `${head}${coreSection}${index.text}${tail}`;

  // 双预算兜底：索引已经按预算渲染；若固定文案或估算误差导致整体超出，先收缩索引，
  // 再收缩浮动核心，最后才允许索引为 0。
  let guard = 0;
  while ((byteLength(text) > totalBytes || estimateTokens(text) > totalTokens) && guard < 100) {
    guard += 1;
    const indexShrinkable = Number.isFinite(indexBudgetBytes) || Number.isFinite(indexBudgetTokens);
    if (indexShrinkable && (indexBudgetBytes > 0 || indexBudgetTokens > 0)) {
      if (Number.isFinite(indexBudgetBytes)) indexBudgetBytes = Math.max(0, indexBudgetBytes - Math.max(256, Math.floor(indexBudgetBytes / 8)));
      if (Number.isFinite(indexBudgetTokens)) indexBudgetTokens = Math.max(0, indexBudgetTokens - 64);
      index = renderIndex(entries, { maxBytes: indexBudgetBytes, maxTokens: indexBudgetTokens });
    } else if (Number.isFinite(coreBudgetBytes) && coreBudgetBytes > 0) {
      coreBudgetBytes = Math.max(0, coreBudgetBytes - Math.max(200, Math.floor(coreBudgetBytes / 4)));
      core = renderCore(coreBudgetBytes);
    } else {
      break;
    }
    const coreSectionNext = core.text ? `${CORE_SECTION_HEADER}\n${core.text}\n\n` : '';
    text = `${head}${coreSectionNext}${index.text}${tail}`;
  }
  const coreSectionFinal = core.text ? `${CORE_SECTION_HEADER}\n${core.text}\n\n` : '';

  return {
    text,
    hash: sha256(text),
    contextBudget: budget,
    totalBytes: byteLength(text),
    totalTokens: estimateTokens(text),
    summaries: {
      globalBytes: byteLength(globalText),
      workspaceBytes: byteLength(workspaceText),
      totalBytes: byteLength(globalText) + byteLength(workspaceText),
      maxBytes: config.maxBytes,
      scopeMaxBytes: config.scopeMaxBytes,
      globalMaxBytes: config.globalMaxBytes,
    },
    core: {
      enabled: config.coreEnabled !== false,
      total: core.total,
      shown: core.items.length,
      omitted: Math.max(0, core.total - core.items.length),
      ids: core.items,
      bytes: byteLength(coreSectionFinal),
      tokens: estimateTokens(coreSectionFinal),
      skipped: core.skipped,
    },
    index: {
      total: index.total,
      shown: index.shown,
      omitted: index.omitted,
      entryIds: index.entryIds ?? [],
      bytes: index.bytes,
      tokens: index.tokens,
    },
    // 宿主/同步基线只应记录真正出现在这张快照里的内容；上下文极小导致截断时，
    // 后续增量会据此补齐，而不是误以为模型已经看过被截掉的摘要/索引/核心。
    visible: {
      workspaceSummary: workspaceText,
      globalSummary: globalText,
      entryIds: index.entryIds ?? [],
      coreIds: core.items,
    },
    config,
  };
}

/** 单条短期记忆的轻量同步指纹。 */
export function entrySyncState(entry) {
  return `${entry.updatedAt || entry.createdAt || ''}:${contentFingerprint(entry.content).slice(0, 16)}`;
}

/** 当前全部活动短期条目的同步指纹表。 */
export function entriesSyncState(entries) {
  const state = {};
  for (const entry of entries ?? []) state[entry.id] = entrySyncState(entry);
  return state;
}

const SUMMARY_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

function summaryHeadingLabel(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim() || '（无标题）';
}

/**
 * 把长期摘要拆成可独立替换的章节。
 *
 * 以正文中最外层的子标题（通常是 `##`）为章节边界；章节内部的 `###` 仍属于该章节。
 * 标题与开头作为单独的 `__preamble__` 章节；只有一个标题时整份摘要算一个 `__full__` 章节。
 * key 只由标题文字（必要时加重复序号）决定，文本变化不会改变 key。
 */
export function splitSummarySections(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!source) return [];
  const lines = source.split('\n');
  const headings = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = SUMMARY_HEADING_RE.exec(line);
    if (match) headings.push({ line: index, level: match[1].length, title: summaryHeadingLabel(match[2]) });
  }
  const h1Headings = headings.filter((item) => item.level === 1);
  // 多个一级标题混排（或唯一的一级标题不在文首）时，必须以一级标题为章节边界，
  // 否则位于两个二级标题之间的一级标题正文会被切成“没有归属”的正文而漏同步。
  const irregularH1 = h1Headings.length > 1
    || (h1Headings.length === 1 && headings[0] !== h1Headings[0]);
  const subLevels = headings.filter((item) => item.level > 1).map((item) => item.level);
  if (!irregularH1 && subLevels.length === 0) {
    return [{ key: '__full__', label: '全文', text: source }];
  }
  const sectionLevel = irregularH1 ? 1 : Math.min(...subLevels);
  const sectionHeadings = headings.filter((item) => item.level === sectionLevel);
  const firstLine = sectionHeadings[0].line;
  const sections = [];
  const preamble = lines.slice(0, firstLine).join('\n').trim();
  if (preamble) sections.push({ key: '__preamble__', label: '标题与开头', text: preamble });

  const occurrences = new Map();
  for (let index = 0; index < sectionHeadings.length; index += 1) {
    const heading = sectionHeadings[index];
    const next = headings.find((item) => item.line > heading.line && item.level <= sectionLevel);
    const end = next ? next.line : lines.length;
    const raw = lines.slice(heading.line, end).join('\n').trim();
    if (!raw) continue;
    const seen = (occurrences.get(heading.title) ?? 0) + 1;
    occurrences.set(heading.title, seen);
    const key = seen === 1 ? heading.title : `${heading.title} #${seen}`;
    sections.push({
      key,
      label: heading.title + (seen === 1 ? '' : ` #${seen}`),
      text: raw,
    });
  }
  return sections;
}

/** 章节 key -> 内容指纹。 */
export function summarySectionsState(textOrSections) {
  const sections = typeof textOrSections === 'string' || textOrSections == null
    ? splitSummarySections(textOrSections)
    : (Array.isArray(textOrSections) ? textOrSections : []);
  const state = {};
  for (const section of sections) {
    if (!section?.key) continue;
    state[section.key] = sha256(section.text ?? '');
  }
  return state;
}

/** 章节状态本身的稳定指纹（章节顺序不参与，只用于声明当前已同步状态）。 */
export function summarySectionsStateHash(state) {
  const entries = Object.entries(state ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(JSON.stringify(entries));
}

/** 对比基线章节和当前章节，返回需要替换/删除的章节。 */
export function diffSummarySections(baselineSections, currentTextOrSections) {
  const current = typeof currentTextOrSections === 'string' || currentTextOrSections == null
    ? splitSummarySections(currentTextOrSections)
    : (Array.isArray(currentTextOrSections) ? currentTextOrSections : []);
  const currentState = summarySectionsState(current);
  if (!baselineSections || typeof baselineSections !== 'object' || Array.isArray(baselineSections)) {
    return { reset: true, changed: current, removed: [], currentState };
  }
  const changed = current.filter((section) => baselineSections[section.key] !== currentState[section.key]);
  const removed = Object.keys(baselineSections)
    .filter((key) => !Object.prototype.hasOwnProperty.call(currentState, key))
    .sort();
  return { reset: false, changed, removed, currentState };
}

/** 从最近的记忆消息中取同步状态；旧版本没有同步状态时返回 null。 */
export function lastMemorySync(messages) {
  let found = null;
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue;
    if (message?.source?.kind !== MEMORY_SOURCE_KIND) continue;
    const text = messageText(message);
    if (!text) continue;
    found = { message, text, sync: message.source?.sync ?? null, form: message.source?.form ?? 'snapshot' };
  }
  return found;
}

/** 从完整快照的短期索引中回退解析 ID -> 索引行（兼容没有 sync 元数据的旧消息）。 */
export function extractIndexEntries(text) {
  const lines = String(text ?? '').split('\n');
  const start = lines.findIndex((line) => line.trim() === INDEX_HEADER);
  if (start < 0) return null;
  const result = new Map();
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^##\s/.test(line)) break;
    const match = /^- (mem-[0-9a-f]{8})\s*·/.exec(line);
    if (match) result.set(match[1], line);
  }
  return result;
}

/**
 * 增量同步：只发送实际变化/失效的模块，不再默认携带整份长期摘要。
 *
 * - 长期摘要按章节替换；只有传递 `summaryReset` 时才做整模块重载。
 * - 短期记忆变化优先发全文；批量过大时退为索引级增量，并明确旧正文作废。
 * - 普通归档与删除/遗忘使用不同失效标记。
 * - 放不下时按“失效标记 → 核心 → 摘要章节 → 条目”优先级截取一部分，
 *   调用方必须只把 included 中列出的状态写进新的同步基线（剩余变化下轮继续）。
 */
export function buildMemoryUpdate(input = {}) {
  const normalizeBudget = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : Number.POSITIVE_INFINITY;
  };
  const maxBytes = normalizeBudget(input.maxBytes, 12000);
  const maxTokens = normalizeBudget(input.maxTokens, 4000);
  const sectionProtocol = input.summaryReset === true
    || input.summaryChanged === true
    || input.summarySections !== undefined
    || input.summaryRemoved !== undefined;
  const fullSummary = sanitizeFrame(String(input.summary ?? '').trim());
  const summarySections = (Array.isArray(input.summarySections) ? input.summarySections : [])
    .filter((section) => section && section.key)
    .map((section) => ({
      key: String(section.key),
      label: String(section.label ?? section.key),
      text: sanitizeFrame(String(section.text ?? '').trim()),
    }))
    .filter((section) => section.text.length > 0);
  const summaryRemoved = [...new Set((Array.isArray(input.summaryRemoved) ? input.summaryRemoved : []).map(String).filter(Boolean))];
  const changed = [...(Array.isArray(input.changedEntries) ? input.changedEntries : [])]
    .sort((a, b) => {
      const left = String(b.updatedAt || b.createdAt || '');
      const right = String(a.updatedAt || a.createdAt || '');
      return left < right ? -1 : left > right ? 1 : String(a.id).localeCompare(String(b.id));
    });
  const removedEntries = Array.isArray(input.removedEntries)
    ? input.removedEntries.map((item) => ({
      id: String(item?.id ?? ''),
      kind: item?.kind === 'archived' ? 'archived' : item?.kind === 'deleted' ? 'deleted' : 'removed',
      summary: String(item?.summary ?? ''),
    })).filter((item) => /^mem-[0-9a-f]{8}$/.test(item.id))
    : (Array.isArray(input.deletedEntries) ? input.deletedEntries : []).map((entry) => ({
      id: String(entry?.id ?? ''),
      kind: 'deleted',
      summary: String(entry?.summary ?? ''),
    })).filter((item) => /^mem-[0-9a-f]{8}$/.test(item.id));
  removedEntries.sort((a, b) => {
    const rank = { deleted: 0, removed: 1, archived: 2 };
    return rank[a.kind] - rank[b.kind] || a.id.localeCompare(b.id);
  });
  const coreChanged = Array.isArray(input.coreChanged) ? input.coreChanged : [];
  const coreRemoved = [...new Set((Array.isArray(input.coreRemoved) ? input.coreRemoved : []).map(String).filter(Boolean))];
  const coreReset = input.coreReset === true;
  const coreItems = Array.isArray(input.coreItems) ? input.coreItems : [];
  const summaryResetRequested = input.summaryReset === true;
  const legacySummary = sectionProtocol ? '' : fullSummary;

  const renderChangedCompact = (entry) => [
    `- ${entry.id}（已更新，旧正文作废；需要最新细节时调用 memory_search）`,
    `  ${formatIndexLine(entry)}`,
  ].join('\n');

  const render = (selection) => {
    const lines = [
      '<system-reminder>',
      '## 长期记忆增量同步',
      '',
      '本消息只包含发生变化的模块，不是完整快照。**未列出的长期摘要章节、短期记忆与浮动核心保持最近一次有效版本；列出的删除/失效项立即作废。**',
      '不要从本消息推断未列出的条目不存在；具体事实仍以 `memory_search` / `memory_lookup` 返回的原文为准。',
    ];

    if (selection.legacySummary) {
      lines.push('', '## 当前长期记忆（最新）', selection.legacySummary || '（暂无长期记忆）');
    }
    if (selection.summaryReset) {
      lines.push(
        '',
        '## 长期记忆模块完整重载',
        '以下为当前完整长期摘要，替换此前整份长期记忆；该模块之外的活跃索引与浮动核心不随之重发。',
        sanitizeFrame(String(selection.summaryFull ?? '').trim()) || '（暂无长期记忆）',
      );
    } else if (!selection.legacySummary) {
      if (selection.summarySections.length > 0) {
        lines.push(
          '',
          '## 长期记忆章节更新',
          '以下章节整段替换；未列出的章节继续保持最近一次有效版本。',
        );
        for (const section of selection.summarySections) {
          lines.push('', `### 替换章节：${section.label}`, section.text);
        }
      }
      if (selection.summaryRemoved.length > 0) {
        lines.push('', '## 长期记忆章节删除', '以下章节整段失效，不得再作为当前长期记忆引用：');
        for (const key of selection.summaryRemoved) lines.push(`- ${key}`);
      }
    }

    if (selection.removedEntries.length > 0) {
      lines.push('', '## 短期记忆失效 / 状态变化');
      for (const item of selection.removedEntries) {
        if (item.kind === 'archived') {
          lines.push(`- ${item.id}（已归档，移出活跃索引；不是删除，仍可通过 archive 检索）${item.summary ? ` · ${oneLine(item.summary, 120)}` : ''}`);
        } else if (item.kind === 'deleted') {
          lines.push(`- ${item.id}（已删除/已遗忘，旧内容立即作废，不得作为当前事实）`);
        } else {
          lines.push(`- ${item.id}（已不在活跃层，旧索引与旧内容不再视为当前有效）`);
        }
      }
    }

    if (selection.coreReset) {
      lines.push('', '## 浮动核心完整重载', '以下为当前全部有效浮动核心；未列出的旧核心项全部失效。');
      if (selection.coreItems.length === 0) lines.push('（当前没有浮动核心）');
      for (const item of selection.coreItems) {
        lines.push(`- ${item.id} · ${item.title || '（无标题）'}`, `  ${item.body || ''}`);
      }
    } else if (selection.coreChanged.length > 0 || selection.coreRemoved.length > 0) {
      lines.push('', '## 浮动核心变化（新版本优先）');
      for (const item of selection.coreChanged) {
        lines.push(`- ${item.id}（最新版）· ${item.title || '（无标题）'}`, `  ${item.body || ''}`);
      }
      for (const id of selection.coreRemoved) {
        lines.push(`- ${id}（已移出浮动核心，旧内容不再作为当前重点）`);
      }
    }

    if (selection.changedEntries.length > 0) {
      if (selection.changedEntryMode === 'compact') {
        lines.push(
          '',
          '## 新增 / 修改的短期记忆（索引级增量）',
          '本批改动较多，仅同步索引；同 ID 旧正文作废，需要细节时调用 `memory_search`。',
        );
        for (const entry of selection.changedEntries) lines.push(renderChangedCompact(entry));
      } else {
        lines.push('', '## 新增 / 修改的短期记忆（新版本优先）', '同 ID 的旧版本立即被下面新版本覆盖。');
        for (const entry of selection.changedEntries) lines.push('', renderEntry(entry));
      }
    }

    lines.push('</system-reminder>');
    return lines.join('\n');
  };

  const emptySelection = {
    legacySummary: '',
    summaryReset: false,
    summaryFull: '',
    summarySections: [],
    summaryRemoved: [],
    removedEntries: [],
    coreReset: false,
    coreItems: [],
    coreChanged: [],
    coreRemoved: [],
    changedEntries: [],
    changedEntryMode: 'full',
  };
  const emptyFits = fits(render(emptySelection), maxBytes, maxTokens);
  const selection = { ...emptySelection };

  const trySetArray = (key, items) => {
    if (!Array.isArray(items) || items.length === 0) return true;
    const candidateAll = { ...selection, [key]: items };
    if (fits(render(candidateAll), maxBytes, maxTokens)) {
      selection[key] = items;
      return true;
    }
    let low = 0;
    let high = items.length - 1;
    let best = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = { ...selection, [key]: items.slice(0, mid + 1) };
      if (fits(render(candidate), maxBytes, maxTokens)) {
        best = mid + 1;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    selection[key] = items.slice(0, best);
    return best === items.length;
  };

  // 先尝试完整模块（含全部变化）；放不下时按优先级分批，以保证剩余变化可在下一轮继续。
  if (!emptyFits) {
    const body = render(emptySelection);
    return {
      tooLarge: true,
      text: body,
      totalBytes: byteLength(body),
      totalTokens: estimateTokens(body),
      changed: 0,
      deleted: 0,
      coreChanged: 0,
      coreRemoved: 0,
      included: { ...emptySelection },
    };
  }

  if (legacySummary) {
    const candidate = { ...selection, legacySummary };
    if (fits(render(candidate), maxBytes, maxTokens)) selection.legacySummary = legacySummary;
  }

  if (summaryResetRequested) {
    const candidate = { ...selection, summaryReset: true, summaryFull: fullSummary };
    if (fits(render(candidate), maxBytes, maxTokens)) {
      selection.summaryReset = true;
      selection.summaryFull = fullSummary;
    }
  }

  // 失效与删除最先进入增量；删除优先于归档。
  trySetArray('removedEntries', removedEntries);

  if (!selection.summaryReset && !selection.legacySummary) {
    trySetArray('summaryRemoved', summaryRemoved);
    trySetArray('summarySections', summarySections);
  }

  if (coreReset) {
    const candidate = { ...selection, coreReset: true, coreItems };
    if (fits(render(candidate), maxBytes, maxTokens)) {
      selection.coreReset = true;
      selection.coreItems = coreItems;
    }
  } else {
    trySetArray('coreRemoved', coreRemoved);
    trySetArray('coreChanged', coreChanged);
  }

  // 短期记忆变化：先尝试全文；批量过大时退为索引级增量；仍过大时只送回前面若干条。
  if (changed.length > 0) {
    for (const mode of ['full', 'compact']) {
      const all = { ...selection, changedEntryMode: mode, changedEntries: changed };
      if (fits(render(all), maxBytes, maxTokens)) {
        selection.changedEntryMode = mode;
        selection.changedEntries = changed;
        break;
      }
      if (mode === 'compact') {
        let low = 0;
        let high = changed.length - 1;
        let best = 0;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const candidate = { ...selection, changedEntryMode: 'compact', changedEntries: changed.slice(0, mid + 1) };
          if (fits(render(candidate), maxBytes, maxTokens)) {
            best = mid + 1;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
        selection.changedEntryMode = 'compact';
        selection.changedEntries = changed.slice(0, best);
      }
    }
  }

  const text = render(selection);
  const anyModule = selection.legacySummary
    || selection.summaryReset
    || selection.summarySections.length > 0
    || selection.summaryRemoved.length > 0
    || selection.removedEntries.length > 0
    || selection.coreReset
    || selection.coreChanged.length > 0
    || selection.coreRemoved.length > 0
    || selection.changedEntries.length > 0;
  if (!fits(text, maxBytes, maxTokens) || !anyModule) {
    return {
      tooLarge: true,
      text,
      totalBytes: byteLength(text),
      totalTokens: estimateTokens(text),
      changed: 0,
      deleted: 0,
      coreChanged: 0,
      coreRemoved: 0,
      included: { ...selection },
    };
  }

  return {
    tooLarge: false,
    form: 'update',
    text,
    hash: sha256(text),
    totalBytes: byteLength(text),
    totalTokens: estimateTokens(text),
    changed: selection.changedEntries.length,
    deleted: selection.removedEntries.length,
    coreChanged: selection.coreChanged.length,
    coreRemoved: selection.coreRemoved.length,
    summarySections: selection.summarySections.length,
    summaryRemoved: selection.summaryRemoved.length,
    summaryReset: selection.summaryReset,
    included: {
      legacySummary: selection.legacySummary,
      summaryReset: selection.summaryReset,
      summaryFull: selection.summaryReset ? selection.summaryFull : '',
      summarySections: selection.summarySections,
      summaryRemoved: selection.summaryRemoved,
      removedEntries: selection.removedEntries,
      coreReset: selection.coreReset,
      coreItems: selection.coreReset ? selection.coreItems : [],
      coreChanged: selection.coreChanged,
      coreRemoved: selection.coreRemoved,
      changedEntries: selection.changedEntries,
      changedEntryMode: selection.changedEntryMode,
    },
  };
}

/**
 * 达到完整快照上限后的有界更新：最新长期记忆 + 最近短期条目。
 * 1.3.0 的同步规划仍保留该函数用于兼容测试；主路径使用 buildMemoryUpdate。
 */
export function buildMemoryDigest(input = {}) {
  const config = { ...DEFAULT_CONFIG, ...(input.config ?? {}) };
  const maxBytes = Math.max(256, input.maxBytes ?? config.digestMaxBytes ?? 6000);
  const maxTokens = Math.max(64, input.maxTokens ?? config.digestMaxTokens ?? 1800);
  const summaryMaxBytes = Math.max(200, input.summaryMaxBytes ?? config.digestSummaryMaxBytes ?? 5000);
  const recentEntries = Math.max(1, input.recentEntries ?? config.digestRecentEntries ?? 24);
  const summary = sanitizeFrame(String(input.summary ?? '').trim());
  const entries = [...(Array.isArray(input.entries) ? input.entries : [])]
    .sort((a, b) => {
      const left = String(b.updatedAt || b.createdAt || '');
      const right = String(a.updatedAt || a.createdAt || '');
      return left < right ? -1 : left > right ? 1 : (a.id < b.id ? -1 : 1);
    })
    .slice(0, recentEntries);

  const header = [
    '<system-reminder>',
    '## 长期记忆更新（精简）',
    '',
    `本消息是 \`${config.privateWorkspace ?? ''}\` 工作区的记忆精简更新，不是完整快照，也不是完整短期索引。`,
    '**本消息是截至当前的最新精简状态。更早的完整快照仍是历史基线；如与旧快照冲突，以本消息为准。**',
    '完整短期索引与原文请按主题调用 `memory_search`；需要完整材料时可调用 `memory_curate`。',
  ].join('\n');
  const footerBase = '\n</system-reminder>';
  const summaryHeading = '\n\n## 长期记忆\n';
  const reserved = byteLength(header) + byteLength(footerBase) + byteLength(summaryHeading) + 220;
  const summaryText = summary
    ? fitTextToBudget(summary, {
      maxBytes: Math.max(200, Math.min(summaryMaxBytes, maxBytes - reserved)),
      maxTokens: Math.max(1, Math.floor(maxTokens * 0.75)),
      suffix: '\n（长期记忆因精简预算截断）',
    })
    : '（暂无长期记忆）';

  const lines = [];
  let omitted = 0;
  let text = `${header}${summaryHeading}${summaryText}\n\n## 最近短期记忆\n`;
  for (let index = 0; index < entries.length; index += 1) {
    const line = formatIndexLine(entries[index]);
    const candidate = `${text}${[...lines, line].join('\n')}${footerBase}`;
    if (!fits(candidate, maxBytes, maxTokens)) {
      omitted += 1;
      continue;
    }
    lines.push(line);
  }
  if (lines.length === 0) lines.push('（没有可展示的近期短期记忆）');
  if (omitted > 0) lines.push(`（另有 ${omitted} 条近期条目未展示）`);
  if (entries.length < (input.entries?.length ?? 0)) {
    lines.push(`（短期记忆共 ${input.entries.length} 条，仅显示最近 ${entries.length} 条）`);
  }
  text = `${text}${lines.join('\n')}${footerBase}`;
  return {
    form: 'digest',
    text,
    hash: sha256(text),
    totalBytes: byteLength(text),
    totalTokens: estimateTokens(text),
    summaryBytes: byteLength(summaryText),
    recentEntries: entries.length,
  };
}

function messageText(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  return parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/** 只统计完整快照；旧版没有 form 的消息按完整快照处理。 */
export function countFullSnapshots(messages) {
  let count = 0;
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue;
    if (message?.source?.kind !== MEMORY_SOURCE_KIND) continue;
    if (message?.source?.form === 'digest' || message?.source?.form === 'update') continue;
    if (messageText(message).length > 0) count += 1;
  }
  return count;
}

/** 精简更新的会话级用量，用于频率和上下文预算限制。 */
export function digestUsage(messages) {
  let count = 0;
  let bytes = 0;
  let tokens = 0;
  let lastTurn = 0;
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue;
    if (message?.source?.kind !== MEMORY_SOURCE_KIND) continue;
    if (message?.source?.form !== 'digest') continue;
    const text = messageText(message);
    count += 1;
    bytes += byteLength(text);
    tokens += estimateTokens(text);
    const turn = Number(message?.source?.turn);
    if (Number.isInteger(turn)) lastTurn = Math.max(lastTurn, turn);
  }
  return { count, bytes, tokens, lastTurn };
}

/** 判断消息数组里是否已经存在完全相同的记忆快照。 */
export function hasSnapshotMessage(messages, snapshotText) {
  const expected = String(snapshotText ?? '');
  if (!expected) return false;
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue;
    if (message?.source?.kind !== MEMORY_SOURCE_KIND) continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = parts
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
    if (text === expected) return true;
  }
  return false;
}

/** 统计会话中已有的记忆快照数量，用于限制长会话累积。 */
export function countSnapshotMessages(messages) {
  let count = 0;
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue;
    if (message?.source?.kind !== MEMORY_SOURCE_KIND) continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const hasText = parts.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.length > 0);
    if (hasText) count += 1;
  }
  return count;
}

/** 判断是否还需要注入快照。内容不变时返回 false，避免重复追加。 */
export function shouldInjectSnapshot(messages, snapshotText) {
  return !hasSnapshotMessage(messages, snapshotText);
}

/** 找出会话中最后一条记忆快照的文本。 */
export function lastSnapshotText(messages) {
  let found = '';
  for (const message of messages ?? []) {
    if (message?.role !== 'user' || message?.source?.kind !== MEMORY_SOURCE_KIND) continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = parts
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
    if (text) found = text;
  }
  return found;
}
