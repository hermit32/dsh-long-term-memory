/**
 * 向量召回 + 索引维护。
 *
 * - recall(): 独立扫描全索引（不经关键词过滤），多分块取最高分，返回前**重新核对源记忆**的存在性/状态/版本；
 * - maintain(): 增量维护队列（新增/修改/删除/归档恢复/核心与摘要变化），失败计数与重试；
 * - 不记录正文与向量。
 */

import { contentHash } from './client.js';
import { chunkText } from './index-store.js';

export class VectorRetriever {
  constructor(options = {}) {
    this.client = options.client;
    this.index = options.index;
    this.validate = options.validate ?? (() => true);
    this.logger = options.logger ?? null;
    this.onChanged = typeof options.onChanged === 'function' ? options.onChanged : null;
    this.config = {
      minSim: Number(options.minSim ?? 0.30),
      topK: Math.max(1, Number(options.topK ?? 30)),
      vectorOnlyMin: Number(options.vectorOnlyMin ?? 0.62),
      batchSize: Math.max(1, Number(options.batchSize ?? 16)),
    };
    this.queue = new Map(); // key -> {op, source, id, text, status}
    this.running = false;
    this.timer = null;
    this.stats = {
      recallCalls: 0, recallHits: 0, recallMs: 0, invalidated: 0,
      // 2C-1：只记录匿名原因/来源，不记录候选 ID、正文或向量。
      invalidatedReasons: { 'source-missing': 0, 'hash-mismatch': 0 },
      invalidatedBySource: { active: 0, archive: 0, summary: 0, memoir: 0, core: 0, other: 0 },
      indexed: 0, removed: 0, failed: 0, pending: 0, lastError: '',
      // v2.3.1：可观测性补全
      emptyResults: 0, degraded: 0, timeouts: 0,
      lastSuccessAt: null, lastErrorAt: null, lastMs: 0,
      hybridRuns: 0, keywordRuns: 0, injectedItems: 0, injectedTokens: 0,
      drainRuns: 0, lastDrainAt: null,
    };
  }

  updateConfig(config = {}) {
    if (config.embeddingMinSim !== undefined) this.config.minSim = Number(config.embeddingMinSim);
    if (config.embeddingTopK !== undefined) this.config.topK = Number(config.embeddingTopK);
    if (config.embeddingVectorOnlyMin !== undefined) this.config.vectorOnlyMin = Number(config.embeddingVectorOnlyMin);
  }

  /** 查询向量召回（降级时返回空数组，不抛错）。 */
  async recall(queryText, options = {}) {
    const started = Date.now();
    this.stats.recallCalls += 1;
    try {
      if (!this.client?.config?.enabled) return { hits: [], reason: 'disabled', ms: 0 };
      if (!this.index?.loaded) return { hits: [], reason: 'index-not-ready', ms: 0 };
      const vector = await this.client.embedOne(String(queryText ?? '').slice(0, 4000));
      if (!vector) return { hits: [], reason: 'no-vector', ms: Date.now() - started };
      const raw = this.index.search(vector, { topK: this.config.topK, minSim: this.config.minSim, accept: options.accept });
      const hits = [];
      for (const hit of raw) {
        const sourceKey = Object.hasOwn(this.stats.invalidatedBySource, hit.source) ? hit.source : 'other';
        const current = this.validate(hit.source, hit.id, options.corpus);
        if (!current) {
          this.stats.invalidated += 1;
          this.stats.invalidatedReasons['source-missing'] += 1;
          this.stats.invalidatedBySource[sourceKey] += 1;
          continue;
        }
        if (current.hash && current.hash !== hit.hash) {
          // 源记忆已变化：先不返回（避免旧向量泄露旧内容），排入重建
          this.stats.invalidated += 1;
          this.stats.invalidatedReasons['hash-mismatch'] += 1;
          this.stats.invalidatedBySource[sourceKey] += 1;
          this.enqueue({ op: 'upsert', source: hit.source, id: hit.id, text: current.text, status: current.status });
          continue;
        }
        hits.push({ source: hit.source, id: hit.id, sim: hit.sim, chunk: hit.chunk, hash: hit.hash });
      }
      this.stats.recallHits += hits.length;
      this.stats.recallMs = Date.now() - started;
      this.stats.lastMs = this.stats.recallMs;
      if (hits.length === 0) this.stats.emptyResults += 1;
      else this.stats.lastSuccessAt = new Date().toISOString();
      return { hits, reason: null, ms: Date.now() - started };
    } catch (error) {
      this.stats.failed += 1;
      this.stats.degraded += 1;
      this.stats.lastError = String(error?.code ?? error?.message ?? error).slice(0, 120);
      this.stats.lastErrorAt = new Date().toISOString();
      if (String(error?.code ?? '').includes('TIMEOUT')) this.stats.timeouts += 1;
      return { hits: [], reason: this.stats.lastError, ms: Date.now() - started };
    }
  }

  /** 把召回结果转成融合用的 Map（source:id → sim）。 */
  static toHitMap(hits) {
    const map = new Map();
    for (const hit of hits ?? []) map.set(`${hit.source}:${hit.id}`, { sim: hit.sim, source: hit.source, hash: hit.hash ?? '' });
    return map;
  }

  enqueue(job) {
    if (!job?.id || !job?.source) return;
    const key = `${job.source}:${job.id}`;
    if (job.op === 'remove') {
      this.queue.set(key, job);
    } else if (!this.queue.has(key) || this.queue.get(key).op !== 'remove') {
      this.queue.set(key, job);
    }
    this.stats.pending = this.queue.size;
    this._changed();
    this._schedule();
  }

  _changed() {
    try { this.onChanged?.(); } catch { /* 诊断回调失败不影响检索 */ }
  }

  /** 丢弃未执行的旧任务；重建开始前使用，避免旧代际任务覆盖新索引。 */
  clearQueue() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queue.clear();
    this.stats.pending = 0;
    this._changed();
  }

  _schedule() {
    if (this.timer || this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain();
    }, 800);
    this.timer.unref?.();
  }

  /** 逐条处理维护队列（串行，失败计数，不阻塞聊天）。 */
  async drain(limit = 32) {
    if (this.running) return { skipped: true };
    // 索引尚未载入时绝不处理增量任务：put/remove 会作用在空对象上，随后被重建结果覆盖。
    if (this.index?.loaded !== true) {
      this.stats.pending = this.queue.size;
      return { skipped: 'index-not-ready', remaining: this.queue.size };
    }
    this.running = true;
    let processed = 0;
    try {
      while (this.queue.size > 0 && processed < limit) {
        const [key, job] = this.queue.entries().next().value;
        this.queue.delete(key);
        processed += 1;
        try {
          if (job.op === 'remove') {
            this.index.remove(job.source, job.id);
            this.stats.removed += 1;
          } else {
            const hash = contentHash(job.text);
            if (!this.index.has(job.source, job.id, hash, job.status)) {
              const parts = chunkText(job.text);
              if (parts.length === 0) {
                this.index.remove(job.source, job.id);
              } else {
                const result = await this.client.embedBatch(parts, { batchSize: parts.length });
                this.index.put(job.source, job.id, hash, result.vectors.map((v) => Float32Array.from(v)), { status: job.status });
                this.stats.indexed += 1;
              }
            }
          }
        } catch (error) {
          this.stats.failed += 1;
          this.stats.lastError = String(error?.code ?? error?.message ?? error).slice(0, 120);
        }
      }
      this.stats.pending = this.queue.size;
      if (processed > 0) {
        this.index.compact();
        this.index.scheduleSave();
      }
    } finally {
      this.running = false;
      this.stats.pending = this.queue.size;
      this.stats.drainRuns += 1;
      this.stats.lastDrainAt = new Date().toISOString();
      this._changed();
      if (this.queue.size > 0) this._schedule();
    }
    return { processed, remaining: this.queue.size };
  }

  /** 全量重建（模型/分块规则变化或索引损坏时）。 */
  async rebuild(items, options = {}) {
    const result = await this.index.buildAtomically(items, async (texts) => {
      const out = await this.client.embedBatch(texts, { batchSize: this.config.batchSize });
      return out.vectors;
    }, { batchSize: this.config.batchSize, onProgress: options.onProgress });
    return result;
  }

  /** v2.3.1：记录最终注入规模与运行通道（用于诊断与后续 UI）。 */
  noteInjection(input = {}) {
    if (input.hybrid) this.stats.hybridRuns += 1;
    else this.stats.keywordRuns += 1;
    this.stats.injectedItems += Number(input.items ?? 0) || 0;
    this.stats.injectedTokens += Number(input.tokens ?? 0) || 0;
  }

  diagnostics() {
    return {
      ...this.stats,
      queue: this.queue.size,
      index: this.index?.status ?? null,
      minSim: this.config.minSim,
      vectorOnlyMin: this.config.vectorOnlyMin,
      topK: this.config.topK,
    };
  }
}
