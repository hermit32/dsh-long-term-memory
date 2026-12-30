/**
 * 共同回忆录（v2.1）。
 *
 * 独立于用户画像与长期摘要的一层叙事记忆：按时间顺序维护双方有意义的交流、
 * 生活趣事、特殊时刻、共同经历、重要约定与相处方式的变化。
 *
 * 与结构化长期记忆的关系：
 * - 每条回忆录条目通过 `关联` 指向短期记忆 ID（mem-xxxxxxxx），不复制正文；
 * - 注入时按相关性挑选，避免与长期摘要重复注入；
 * - 短条目的结构化事实仍以 raw_memories.md 为准。
 * @module dsh-memory-feiyu/memoir
 */
import { chronologically } from './diary.js';
import { randomBytes, createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { byteLength, estimateTokens, fitTextToBudget, oneLine, truncateUtf8 } from './text.js';
import { formatIsoWithOffset } from './store.js';
import { categoryPath, isTransientCategory, normalizeCategory } from './taxonomy.js';
import { normalizeAffect } from './lifecycle.js';

export const MEMOIR_HEADER = '<!-- feiyu-memoir v1 · 由 dsh-memory-feiyu 维护，按时间顺序排列 -->';
export const MEMOIR_ID_RE = /^mm-[0-9a-f]{8}$/;
const MEMOIR_HEADING_RE = /^## (mm-[0-9a-f]{8})\s*$/;
const KEEP_VERSIONS = 30;

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function emptyItem(id) {
  return {
    id,
    at: '',
    title: '',
    category: '',
    affect: 0,
    related: [],
    background: '',
    course: '',
    followup: '',
    quote: '',
    status: 'active',
    archivedAt: '',
    archiveReason: '',
  };
}

/** 渲染一条回忆录条目。正文段落每行缩进两个空格。 */
export function renderMemoirItem(item) {
  const lines = [
    `## ${item.id}`,
    `- 时间: ${item.at}`,
    `- 标题: ${oneLine(item.title ?? '', 120)}`,
  ];
  if (item.category) lines.push(`- 分类: ${item.category}`);
  if (item.affect) lines.push(`- 情感: ${item.affect}`);
  if (item.related?.length) lines.push(`- 关联: ${item.related.join(', ')}`);
  if (item.status === 'archived') {
    lines.push('- 状态: archived', `- 归档于: ${item.archivedAt ?? ''}`, `- 归档原因: ${oneLine(item.archiveReason ?? '', 80)}`);
  }
  const block = (label, value) => {
    const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) return;
    lines.push(`- ${label}:`);
    for (const line of text.split('\n')) lines.push(`  ${line}`);
  };
  block('背景', item.background);
  block('经过', item.course);
  block('后续', item.followup);
  block('原话', item.quote);
  return lines.join('\n');
}

function parseMemoirBlock(lines, id) {
  const item = emptyItem(id);
  let field = '';
  const buffers = { background: [], course: [], followup: [], quote: [] };
  for (const line of lines) {
    if (field && line.startsWith('  ')) {
      buffers[field].push(line.slice(2));
      continue;
    }
    const meta = /^- ([^:：]+)[:：]\s?(.*)$/.exec(line);
    if (!meta) {
      if (line.trim() === '') {
        if (field && buffers[field].length > 0) buffers[field].push('');
      }
      continue;
    }
    const key = meta[1].trim();
    const value = meta[2];
    switch (key) {
      case '时间': item.at = value.trim(); field = ''; break;
      case '标题': item.title = value.trim(); field = ''; break;
      case '分类': item.category = normalizeCategory(value) || ''; field = ''; break;
      case '情感': item.affect = normalizeAffect(value); field = ''; break;
      case '关联': item.related = value.split(/[,，\s]+/).map((part) => part.trim()).filter((part) => /^mem-[0-9a-f]{8}$/.test(part)); field = ''; break;
      case '状态': item.status = value.trim().toLowerCase() === 'archived' ? 'archived' : 'active'; field = ''; break;
      case '归档于': item.archivedAt = value.trim(); field = ''; break;
      case '归档原因': item.archiveReason = value.trim(); field = ''; break;
      case '背景': field = 'background'; break;
      case '经过': field = 'course'; break;
      case '后续': field = 'followup'; break;
      case '原话': field = 'quote'; break;
      default: field = ''; break;
    }
  }
  for (const key of Object.keys(buffers)) item[key] = buffers[key].join('\n').replace(/\s+$/u, '');
  if (!item.at) throw new Error(`回忆录 ${id} 缺少时间`);
  if (!item.title) throw new Error(`回忆录 ${id} 缺少标题`);
  return item;
}

/** 解析回忆录文档。坏块进 errors，不影响其它条目。 */
export function parseMemoir(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let current = null;
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      current = { id: MEMOIR_HEADING_RE.exec(line)?.[1] ?? '', lines: [] };
      blocks.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  const items = [];
  const errors = [];
  const seen = new Set();
  for (const block of blocks) {
    if (!block.id) { errors.push({ id: '', reason: '回忆录标题不是合法的 mm-xxxxxxxx' }); continue; }
    if (seen.has(block.id)) { errors.push({ id: block.id, reason: '回忆录 ID 重复' }); continue; }
    try {
      items.push(parseMemoirBlock(block.lines, block.id));
      seen.add(block.id);
    } catch (error) {
      errors.push({ id: block.id, reason: String(error?.message ?? error) });
    }
  }
  return { items, errors };
}

/** 渲染回忆录文档。 */
export function renderMemoir(items) {
  const sorted = [...items].sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)));
  const body = sorted.map(renderMemoirItem).join('\n\n');
  return `${MEMOIR_HEADER}\n${body ? `\n${body}\n` : ''}`;
}

/** 注入用的小节：按给定顺序渲染，超出预算时截断并标注。 */
export function renderMemoirSection(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return { text: '', shown: 0, total: 0, bytes: 0, tokens: 0 };
  const maxBytes = Math.max(0, Number(options.maxBytes ?? 2400));
  const maxTokens = Math.max(0, Number(options.maxTokens ?? 1200));
  const header = '## 共同回忆录摘录';
  const blocks = [];
  let usedBytes = byteLength(header) + 1;
  let usedTokens = estimateTokens(header);
  let shown = 0;
  for (const item of list) {
    const when = String(item.at ?? '').slice(0, 10);
    const node = item.category ? ` · ${categoryPath(item.category)}` : '';
    const text = `- ${when}${node} · ${oneLine(item.title ?? '', 60)}\n  ${oneLine(item.course || item.background || '', 180)}`;
    const bytes = byteLength(text) + 1;
    const tokens = estimateTokens(text);
    if (maxBytes > 0 && usedBytes + bytes > maxBytes) break;
    if (maxTokens > 0 && usedTokens + tokens > maxTokens) break;
    blocks.push(text);
    usedBytes += bytes;
    usedTokens += tokens;
    shown += 1;
  }
  if (shown === 0) return { text: '', shown: 0, total: list.length, bytes: 0, tokens: 0 };
  const omitted = list.length - shown;
  const text = [header, ...blocks, omitted > 0 ? `（另有 ${omitted} 条共同回忆未展示，可用 memory_memoir 查看）` : ''].filter(Boolean).join('\n');
  return { text, shown, total: list.length, bytes: byteLength(text), tokens: estimateTokens(text) };
}

/** 从会话里挑选“值得写进回忆录”的候选（纯规则，供回填与降级路径使用）。 */
export function scoreMemoirCandidate(input = {}) {
  const text = String(input.text ?? '');
  const signals = [
    ['共用时间', /(一起|陪我|和我|跟你|我们)/],
    ['首次/纪念', /(第一次|头一回|纪念|还记得|那天|当时)/],
    ['约定', /(约定|说好|以后每|照旧|老规矩|答应)/],
    ['特殊称呼', /(叫你|喊你|外号|梗|昵称)/],
    ['情感表达', /(喜欢|爱你|想你了|抱抱|舍不得|感动|心疼|开心)/],
  ];
  const matched = signals.filter(([, re]) => re.test(text)).map(([label]) => label);
  return { score: matched.length, matched };
}

/**
 * 共同回忆录存储。
 */
export class MemoirStore {
  /**
   * @param {{memoryDir:string, onChanged?:Function, itemMaxBytes?:number, keepVersions?:number, now?:()=>Date, idFactory?:()=>string, logger?:object}} options
   */
  constructor(options = {}) {
    if (!options.memoryDir) throw new TypeError('MemoirStore: memoryDir 必填');
    this.memoryDir = path.resolve(options.memoryDir);
    this.revision = 0;
    this.onChanged = options.onChanged;
    this.itemMaxBytes = Math.max(200, Number(options.itemMaxBytes ?? 2400));
    this.keepVersions = Math.max(1, Number(options.keepVersions ?? KEEP_VERSIONS));
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => `mm-${randomBytes(4).toString('hex')}`);
    this.logger = options.logger;
    this.file = path.join(this.memoryDir, 'memoir.md');
    this.historyDir = path.join(this.memoryDir, 'memoir_history');
    this.historyIndexFile = path.join(this.historyDir, 'index.json');
    this.changesFile = path.join(this.memoryDir, 'memoir_changes.jsonl');
    this._queue = Promise.resolve();
    this._initialized = false;
  }

  async init() {
    if (this._initialized) return this;
    await fs.mkdir(this.memoryDir, { recursive: true });
    await fs.mkdir(this.historyDir, { recursive: true });
    try {
      await fs.access(this.file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await fs.writeFile(this.file, `${MEMOIR_HEADER}\n`, { encoding: 'utf8', flag: 'wx' });
    }
    this._initialized = true;
    return this;
  }

  _exclusive(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  _stamp() {
    return formatIsoWithOffset(this.now(), 480);
  }

  async _read(forWrite = false) {
    await this.init();
    const text = await fs.readFile(this.file, 'utf8');
    const parsed = parseMemoir(text);
    if (forWrite && (parsed.errors.length || (!parsed.items.length && text.trim() && text.trim() !== MEMOIR_HEADER))) {
      throw new Error('回忆录无法完整解析，已停止写入以保护原文');
    }
    if (parsed.errors.length > 0) {
      this.logger?.warn?.(`[dsh-memory-feiyu] 回忆录有 ${parsed.errors.length} 个坏块：${parsed.errors.map((error) => error.id || error.reason).join(', ')}`);
    }
    return parsed.items;
  }

  async _write(items, meta = {}) {
    if (items.some(item => /[\r\n]/.test(item.at))) throw new Error('回忆录时间必须为单行');
    const text = renderMemoir(items);
    const roundTrip = parseMemoir(text);
    if (roundTrip.errors.length || roundTrip.items.length !== items.length) throw new Error('回忆录写入校验失败');
    await this._snapshot(text, meta);
    const tmp = path.join(this.memoryDir, `.memoir.${process.pid}.${Date.now()}.tmp`);
    await fs.writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(tmp, this.file);
    this.revision++;
    this.onChanged?.();
    return text;
  }

  async _snapshot(currentText, meta = {}) {
    let index = { version: 0, files: [] };
    try {
      index = JSON.parse(await fs.readFile(this.historyIndexFile, 'utf8'));
      if (!Array.isArray(index.files)) index.files = [];
    } catch {
      index = { version: 0, files: [] };
    }
    const nextVersion = Number(index.version ?? 0) + 1;
    const name = `${String(nextVersion).padStart(4, '0')}.md`;
    await fs.writeFile(path.join(this.historyDir, name), currentText, { encoding: 'utf8', flag: 'wx' });
    index.version = nextVersion;
    index.files.push({ version: nextVersion, file: name, at: new Date().toISOString(), hash: sha256(currentText), action: String(meta.action ?? 'write'), id: String(meta.id ?? '') });
    while (index.files.length > this.keepVersions) {
      const dropped = index.files.shift();
      if (typeof dropped?.file === 'string' && /^\d{4,}\.md$/.test(dropped.file) && dropped.file !== name) {
        await fs.unlink(path.join(this.historyDir, dropped.file)).catch(() => {});
      }
    }
    await fs.writeFile(this.historyIndexFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  }

  async _log(record) {
    await fs.appendFile(this.changesFile, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async list(options = {}) {
    const items = await this._read();
    const includeArchived = options.includeArchived === true;
    return chronologically(items.filter(item => includeArchived || item.status !== 'archived'));
  }

  async get(id) {
    const needle = String(id ?? '').trim();
    if (!MEMOIR_ID_RE.test(needle)) throw new TypeError('回忆录 ID 必须是 mm-xxxxxxxx 格式');
    const items = await this._read();
    return items.find((item) => item.id === needle) ?? null;
  }

  /**
   * 新增一条共同回忆。
   * @param {{title:string, at?:string, background?:string, course?:string, followup?:string, quote?:string, related?:string[], affect?:number, category?:string, dedupe?:boolean}} input
   */
  async add(input = {}) {
    return this._exclusive(async () => {
      const items = await this._read(true);
      const title = oneLine(input.title ?? '', 120);
      if (!title) throw new TypeError('回忆录条目必须有标题');
      const at = String(input.at ?? '').trim() || this._stamp();
      const entry = {
        ...emptyItem(''),
        at,
        title,
        category: normalizeCategory(input.category) || 'relation.memory',
        affect: normalizeAffect(input.affect),
        related: [...new Set((Array.isArray(input.related) ? input.related : []).filter((id) => /^mem-[0-9a-f]{8}$/.test(String(id))))],
        background: truncateUtf8(String(input.background ?? '').trim(), Math.floor(this.itemMaxBytes / 4)),
        course: truncateUtf8(String(input.course ?? '').trim(), Math.floor(this.itemMaxBytes / 2)),
        followup: truncateUtf8(String(input.followup ?? '').trim(), Math.floor(this.itemMaxBytes / 4)),
        quote: truncateUtf8(String(input.quote ?? '').trim(), Math.floor(this.itemMaxBytes / 4)),
      };
      const fingerprint = sha256(`${at.slice(0, 10)}|${title}|${entry.course}|${entry.background}`);
      const duplicate = items.find((item) => sha256(`${item.at.slice(0, 10)}|${item.title}|${item.course}|${item.background}`) === fingerprint);
      if (duplicate) return { created: false, duplicate: true, item: duplicate };
      const ids = new Set(items.map((item) => item.id));
      let id = '';
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const candidate = this.idFactory();
        if (!MEMOIR_ID_RE.test(candidate)) throw new Error('idFactory 必须生成 mm-xxxxxxxx 格式的 ID');
        if (!ids.has(candidate)) { id = candidate; break; }
      }
      if (!id) throw new Error('无法生成唯一回忆录 ID');
      entry.id = id;
      items.push(entry);
      await this._write(items, { action: 'add', id });
      await this._log({ at: this._stamp(), action: 'add', id, title, related: entry.related });
      return { created: true, item: entry };
    });
  }

  /** 修改一条回忆。修改前留版本快照。 */
  async update(id, patch = {}, reason = '') {
    return this._exclusive(async () => {
      const items = await this._read(true);
      const needle = String(id ?? '').trim();
      const index = items.findIndex((item) => item.id === needle);
      if (index < 0) throw new Error(`没有找到回忆录条目 ${needle}`);
      const current = items[index];
      const next = { ...current };
      const changed = [];
      const assign = (key, value) => {
        if (value === undefined) return;
        if (String(next[key] ?? '') !== String(value ?? '')) { next[key] = value; changed.push(key); }
      };
      if (patch.title !== undefined) assign('title', oneLine(patch.title, 120));
      if (patch.at !== undefined) assign('at', String(patch.at).trim() || current.at);
      if (patch.background !== undefined) assign('background', String(patch.background).trim());
      if (patch.course !== undefined) assign('course', String(patch.course).trim());
      if (patch.followup !== undefined) assign('followup', String(patch.followup).trim());
      if (patch.quote !== undefined) assign('quote', String(patch.quote).trim());
      if (patch.category !== undefined) assign('category', normalizeCategory(patch.category));
      if (patch.affect !== undefined) {
        const value = normalizeAffect(patch.affect);
        if (value !== current.affect) { next.affect = value; changed.push('affect'); }
      }
      if (patch.related !== undefined) {
        const related = [...new Set((Array.isArray(patch.related) ? patch.related : []).filter((value) => /^mem-[0-9a-f]{8}$/.test(String(value))))];
        if (related.join(',') !== (current.related ?? []).join(',')) { next.related = related; changed.push('related'); }
      }
      if (changed.length === 0) return { changed: false, item: current, fields: [] };
      items[index] = next;
      await this._write(items, { action: 'update', id: needle });
      await this._log({ at: this._stamp(), action: 'update', id: needle, reason: oneLine(reason, 160), fields: changed, before: { title: current.title, course: current.course } });
      return { changed: true, item: next, fields: changed };
    });
  }

  /** 追加“后续发展”，保留原段落。 */
  async appendFollowup(id, text, reason = 'followup') {
    const value = String(text ?? '').trim();
    if (!value) throw new TypeError('后续内容不能为空');
    const current = await this.get(id);
    if (!current) throw new Error(`没有找到回忆录条目 ${id}`);
    const merged = current.followup ? `${current.followup}\n${value}` : value;
    return this.update(id, { followup: merged }, reason);
  }

  /** 归档（不删除）：退出注入与列表默认视图。 */
  async archive(id, reason = 'manual') {
    return this._exclusive(async () => {
      const items = await this._read(true);
      const needle = String(id ?? '').trim();
      const index = items.findIndex((item) => item.id === needle);
      if (index < 0) throw new Error(`没有找到回忆录条目 ${needle}`);
      if (items[index].status === 'archived') return { changed: false, item: items[index] };
      items[index] = { ...items[index], status: 'archived', archivedAt: this._stamp(), archiveReason: oneLine(reason, 80) };
      await this._write(items, { action: 'archive', id: needle });
      await this._log({ at: this._stamp(), action: 'archive', id: needle, reason: oneLine(reason, 160) });
      return { changed: true, item: items[index] };
    });
  }

  async restore(id) {
    return this._exclusive(async () => {
      const items = await this._read(true);
      const needle = String(id ?? '').trim();
      const index = items.findIndex((item) => item.id === needle);
      if (index < 0) throw new Error(`没有找到回忆录条目 ${needle}`);
      if (items[index].status !== 'archived') return { changed: false, item: items[index] };
      items[index] = { ...items[index], status: 'active', archivedAt: '', archiveReason: '' };
      await this._write(items, { action: 'restore', id: needle });
      await this._log({ at: this._stamp(), action: 'restore', id: needle });
      return { changed: true, item: items[index] };
    });
  }

  /**
   * 清理指向已删除/不存在的短期记忆的关联。
   * 记忆被删除后，回忆录不得继续用它的 ID 作为证据。
   */
  async reconcile(validMemIds = []) {
    return this._exclusive(async () => {
      const valid = new Set((validMemIds ?? []).map(String));
      const items = await this._read(true);
      let touched = 0;
      const next = items.map((item) => {
        const kept = (item.related ?? []).filter((id) => valid.has(id));
        if (kept.length === (item.related ?? []).length) return item;
        touched += 1;
        return { ...item, related: kept };
      });
      if (touched === 0) return { changed: false, touched: 0 };
      await this._write(next, { action: 'reconcile' });
      await this._log({ at: this._stamp(), action: 'reconcile', touched });
      return { changed: true, touched };
    });
  }

  async history(limit = 20) {
    try {
      const index = JSON.parse(await fs.readFile(this.historyIndexFile, 'utf8'));
      return (index.files ?? []).slice(-limit).reverse();
    } catch {
      return [];
    }
  }

  async stats() {
    const items = await this._read();
    const active = items.filter((item) => item.status !== 'archived');
    return {
      total: items.length,
      active: active.length,
      archived: items.length - active.length,
      linked: active.filter((item) => (item.related ?? []).length > 0).length,
      transient: active.filter((item) => isTransientCategory(item.category)).length,
      bytes: byteLength(renderMemoir(items)),
    };
  }
}
