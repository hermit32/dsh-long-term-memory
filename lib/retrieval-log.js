/**
 * 检索可观测性（v2.2）。
 *
 * 只记录**元数据**：时间、会话、回合、耗时、各来源候选量、选中量、匹配类型、
 * 去重/跳过/截断原因、注入字节与 token、冷库命中、是否降级/报错。
 * 不记录任何对话文本或记忆正文；对未知字段一律丢弃（白名单写入）。
 *
 * 日志按行数轮转：超过 maxLines 时保留最近一半，重写为单个文件。
 * 同时维护进程内计数器，供 memory_status / runtime.json 展示四类不同命中：
 *   candidate（检索候选）、injected（自动注入）、toolRead（模型主动查阅）、cited（回答引用）。
 *
 * @module dsh-memory-feiyu/retrieval-log
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

const ALLOWED_KEYS = [
  'at', 'trigger', 'sessionId', 'turn', 'durationMs', 'queryChars', 'queryTokens',
  'historyIntent', 'intentReasons', 'candidates', 'candidatesCollected', 'candidatesKept',
  'candidatesBySource', 'relatedAdded', 'kept', 'selected', 'dropped', 'droppedReasons',
  'matchTypes', 'archiveSelected', 'injected', 'injectedBytes', 'injectedTokens',
  'clipped', 'skipped', 'skippedReason', 'degraded', 'errorCode', 'topScore', 'tool', 'returned',
];

const LLM_ALLOWED_KEYS = [
  'at', 'purpose', 'provider', 'model', 'reasoningEffort', 'status', 'attempts', 'requests',
  'textChars', 'reasoningChars', 'finish', 'usage', 'usageSource', 'estimatedTextTokens', 'durationMs', 'errorCode',
];

// 2C-3 辅助检索审计日志：仅匿名元数据，不含正文、候选 ID、原始 sessionId 或模型输出。
const ASSISTED_ALLOWED_KEYS = [
  'at', 'mode', 'strategy', 'decision', 'reason', 'sessionRef', 'turn', 'durationMs', 'llmDurationMs',
  'promptTokensEstimate', 'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'usageSource', 'requests',
  'failure', 'errorCode', 'oldCount', 'newCount', 'added', 'removed', 'overlap', 'changed',
  'llmCalled', 'provider', 'model', 'reasoningEffort', 'injected',
];

function pick(record, keys = ALLOWED_KEYS) {
  const output = {};
  for (const key of keys) {
    if (record?.[key] === undefined) continue;
    output[key] = record[key];
  }
  return output;
}

export class RetrievalLog {
  /**
   * @param {{file:string, maxLines?:number, enabled?:boolean, now?:()=>Date}} options
   */
  constructor(options = {}) {
    this.file = options.file;
    this.llmFile = options.llmFile ?? (this.file ? path.join(path.dirname(this.file), 'llm_calls.jsonl') : '');
    this.assistedFile = options.assistedFile ?? (this.file ? path.join(path.dirname(this.file), 'assisted_log.jsonl') : '');
    this.maxLines = Math.max(100, Number(options.maxLines ?? 2000));
    this.enabled = options.enabled !== false;
    this.now = options.now ?? (() => new Date());
    this.recent = [];
    this.recentLlm = [];
    this.onChanged = typeof options.onChanged === 'function' ? options.onChanged : null;
    this.counters = {
      runs: 0,
      injected: 0,
      empty: 0,
      degraded: 0,
      errors: 0,
      // 候选（裁剪前/裁剪后）与注入分开；工具调用与工具返回分开；用户复述与助手引用分开。
      candidatesCollected: 0,
      candidatesKept: 0,
      candidateHits: 0,
      injectedItems: 0,
      toolCalls: 0,
      toolReturns: 0,
      toolReads: 0,
      userMentions: 0,
      assistantCitations: 0,
      citedHits: 0,
      archiveSelected: 0,
      injectedBytes: 0,
      injectedTokens: 0,
      snapshots: 0,
      snapshotBytes: 0,
      snapshotTokens: 0,
      updates: 0,
      updateBytes: 0,
      updateTokens: 0,
      llmCalls: 0,
      llmFailed: 0,
      llmUsageKnown: 0,
      llmTokens: 0,
      // 自动召回五阶段漏斗：执行查询 → 候选 → 渲染 → 进入消息队列 → 请求消费。
      // 最后一项在插件侧不可观测，诊断固定输出 unknown。
      autoQueries: 0,
      autoResults: 0,
      autoCandidates: 0,
      autoKept: 0,
      autoRendered: 0,
      autoRenderItems: 0,
      autoRenderTokens: 0,
      autoQueued: 0,
      autoQueuedItems: 0,
      autoQueuedTokens: 0,
      byTrigger: {},
      lastAt: null,
      countersAt: null,
    };
    this._chain = Promise.resolve();
    this._lines = 0;
  }

  _changed() {
    this.counters.countersAt = this.now().toISOString();
    try { this.onChanged?.(this.counters); } catch { /* 回调失败不影响主流程 */ }
  }

  /** 记录一次检索（自动召回或工具查阅）。失败不影响主流程。 */
  async record(input = {}) {
    const record = pick({ ...input, at: input.at ?? this.now().toISOString() });
    this._count(record);
    this.recent.push(record);
    if (this.recent.length > 40) this.recent = this.recent.slice(-40);
    if (!this.enabled || !this.file) return record;
    this._chain = this._chain.then(() => this._appendLine(record)).catch(() => {});
    await this._chain.catch(() => {});
    return record;
  }

  _count(record) {
    const c = this.counters;
    c.runs += 1;
    c.lastAt = record.at ?? null;
    const trigger = String(record.trigger ?? 'auto');
    c.byTrigger[trigger] = (c.byTrigger[trigger] ?? 0) + 1;
    if (record.candidatesCollected) c.candidatesCollected += Number(record.candidatesCollected) || 0;
    else if (record.candidates) c.candidatesCollected += Number(record.candidates) || 0;
    if (record.candidatesKept) c.candidatesKept += Number(record.candidatesKept) || 0;
    else if (record.kept) c.candidatesKept += Number(record.kept) || 0;
    if (record.candidates) c.candidateHits += Number(record.candidates) || 0;
    if (record.trigger === 'tool') {
      c.toolCalls += 1;
      c.toolReturns += Number(record.returned ?? record.selected ?? 0) || 0;
      c.toolReads += 1;
    } else if (record.injected) {
      c.injected += 1;
    } else if (record.selected === 0) {
      c.empty += 1;
    }
    c.injectedItems += Number(record.selected ?? 0) || 0;
    c.archiveSelected += Number(record.archiveSelected ?? 0) || 0;
    c.injectedBytes += Number(record.injectedBytes ?? 0) || 0;
    c.injectedTokens += Number(record.injectedTokens ?? 0) || 0;
    if (record.degraded) c.degraded += 1;
    if (record.errorCode) c.errors += 1;
  }

  /** 自动召回：一次实际进入检索执行。 */
  noteAutoQuery() {
    this.counters.autoQueries += 1;
    this._changed();
  }

  /** 自动召回：检索已返回并完成渲染评估；items/tokens 是准备渲染的规模，不代表已入队或已消费。 */
  noteAutoResult(input = {}) {
    const c = this.counters;
    c.autoResults += 1;
    c.autoCandidates += Number(input.candidates ?? 0) || 0;
    c.autoKept += Number(input.kept ?? 0) || 0;
    if (input.rendered) {
      c.autoRendered += 1;
      c.autoRenderItems += Number(input.items ?? 0) || 0;
      c.autoRenderTokens += Number(input.tokens ?? 0) || 0;
    }
    this._changed();
  }

  /** 自动召回：召回消息已写入本步 decision.messages（尚未证明模型请求已消费）。 */
  noteAutoQueued(input = {}) {
    const c = this.counters;
    c.autoQueued += 1;
    c.autoQueuedItems += Number(input.items ?? 0) || 0;
    c.autoQueuedTokens += Number(input.tokens ?? 0) || 0;
    this._changed();
  }

  /** 完整快照 / 增量同步计数（与"自动召回"完全分开）。 */
  async noteSync(input = {}) {
    const form = String(input.form ?? 'update');
    const record = pick({
      at: this.now().toISOString(), trigger: 'sync', form,
      injectedBytes: input.bytes ?? 0, injectedTokens: input.tokens ?? 0,
      selected: input.items ?? 0, skippedReason: input.reason ?? undefined,
    });
    const c = this.counters;
    if (form === 'snapshot') { c.snapshots += 1; c.snapshotBytes += Number(input.bytes ?? 0) || 0; c.snapshotTokens += Number(input.tokens ?? 0) || 0; }
    else { c.updates += 1; c.updateBytes += Number(input.bytes ?? 0) || 0; c.updateTokens += Number(input.tokens ?? 0) || 0; }
    this.recent.push(record);
    if (this.recent.length > 40) this.recent = this.recent.slice(-40);
    this._changed();
    if (!this.enabled || !this.file) return;
    this._chain = this._chain.then(() => this._appendLine(record)).catch(() => {});
    await this._chain.catch(() => {});
  }

  /**
   * 后台模型调用记录（只记元数据：provider/model/用途/状态/重试/用量）。
   * 没有真实 usage 时 usage 记 null、usageSource 记 'unknown'，估算值单独放在 estimatedTextTokens。
   */
  async recordLlmCall(input = {}) {
    const record = pick({ at: input.at ?? this.now().toISOString(), ...input }, LLM_ALLOWED_KEYS);
    const c = this.counters;
    c.llmCalls += 1;
    if (record.status !== 'ok') c.llmFailed += 1;
    const usageTokens = Number(record.usage?.totalTokens ?? record.usage?.total_tokens ?? NaN);
    if (Number.isFinite(usageTokens)) { c.llmUsageKnown += 1; c.llmTokens += usageTokens; }
    this.recentLlm.push(record);
    if (this.recentLlm.length > 30) this.recentLlm = this.recentLlm.slice(-30);
    this._changed();
    if (!this.enabled || !this.llmFile) return record;
    const line = `${JSON.stringify(record)}\n`;
    this._chain = this._chain
      .then(() => fs.appendFile(this.llmFile, line, 'utf8'))
      .then(() => this._rotateIfNeeded(this.llmFile))
      .catch(() => {});
    await this._chain.catch(() => {});
    return record;
  }

  async _rotateIfNeeded(file) {
    try {
      const text = await fs.readFile(file, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      if (lines.length <= this.maxLines) return;
      const keep = lines.slice(-Math.floor(this.maxLines / 2));
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, `${keep.join('\n')}\n`, 'utf8');
      await fs.rename(tmp, file);
    } catch {
      // 轮转失败不影响记录。
    }
  }

  /** 模型主动调用工具读取记忆时计数（与"自动注入"分开统计）。 */
  async noteToolRead(tool, extra = {}) {
    const c = this.counters;
    c.toolCalls += 1;
    c.toolReturns += Number(extra?.returned ?? extra?.selected ?? 0) || 0;
    c.toolReads += 1;
    c.byTrigger[tool] = (c.byTrigger[tool] ?? 0) + 1;
    const record = pick({ at: this.now().toISOString(), trigger: 'tool', tool, injected: false, ...extra });
    this.recent.push(record);
    if (this.recent.length > 40) this.recent = this.recent.slice(-40);
    this._changed();
    if (!this.enabled || !this.file) return;
    this._chain = this._chain.then(() => this._appendLine(record)).catch(() => {});
    await this._chain.catch(() => {});
  }

  /** 最终回答引用计数（由 usage 命中回填），区分助手引用与用户复述。 */
  noteCited(count, reason = 'both') {
    const n = Math.max(0, Number(count) || 0);
    this.counters.citedHits += n;
    if (reason === 'assistant' || reason === 'both') this.counters.assistantCitations += n;
    if (reason === 'user' || reason === 'both') this.counters.userMentions += n;
    this._changed();
  }

  /**
   * 2C-3：写辅助检索独立审计日志。
   * 不修改 retrievalLog.counters / recent，因此 shadow 不会影响正式注入、命中或 LLM 计数。
   * 只接受白名单元数据字段（无正文、无候选 ID、无原始 sessionId）。
   */
  async recordAssisted(input = {}) {
    const record = pick({ ...input, at: input.at ?? this.now().toISOString() }, ASSISTED_ALLOWED_KEYS);
    if (!this.enabled || !this.assistedFile) return record;
    const line = `${JSON.stringify(record)}\n`;
    this._chain = this._chain
      .then(() => fs.appendFile(this.assistedFile, line, 'utf8'))
      .then(() => this._rotateIfNeeded(this.assistedFile))
      .catch(() => {});
    await this._chain.catch(() => {});
    return record;
  }

  summary() {
    const c = this.counters;
    const avg = (total, divisor = c.runs) => (divisor > 0 ? Math.round((total / divisor) * 10) / 10 : 0);
    return {
      ...c,
      avgBytes: avg(c.injectedBytes),
      avgTokens: avg(c.injectedTokens),
      avgItems: avg(c.injectedItems),
      avgSnapshotTokens: avg(c.snapshotTokens, c.snapshots),
      avgUpdateTokens: avg(c.updateTokens, c.updates),
      recent: this.recent.slice(-8),
      recentLlm: this.recentLlm.slice(-5),
    };
  }

  async _appendLine(record) {
    await fs.appendFile(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    this._lines = (this._lines ?? 0) + 1;
    if (this._lines > this.maxLines) await this._maybeRotate();
  }

  async _maybeRotate() {
    try {
      const text = await fs.readFile(this.file, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      if (lines.length <= this.maxLines) { this._lines = lines.length; return; }
      const keep = lines.slice(-Math.floor(this.maxLines / 2));
      const tmp = path.join(path.dirname(this.file), `.${path.basename(this.file)}.tmp`);
      await fs.writeFile(tmp, `${keep.join('\n')}\n`, 'utf8');
      await fs.rename(tmp, this.file);
      this._lines = keep.length;
    } catch {
      // 轮转失败不影响记录。
    }
  }

  async readStats() {
    try {
      const text = await fs.readFile(this.file, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      return { lines: lines.length, bytes: Buffer.byteLength(text, 'utf8') };
    } catch {
      return { lines: 0, bytes: 0 };
    }
  }
}
