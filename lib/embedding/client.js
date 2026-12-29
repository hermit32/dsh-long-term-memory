/**
 * 本地 Embedding worker 客户端（stdio，无 HTTP 端口）。
 *
 * 设计要点：
 * - 惰性启动：第一次需要向量时才 spawn；空闲 N 秒自动释放；可配置常驻。
 * - 请求 ID 对应、并发上限、队列上限、超时（冷启动/预热分别计）、取消、进程退出恢复。
 * - 连续失败熔断，熔断期间直接降级（调用方回退关键词），不阻塞聊天。
 * - 只关闭自己创建的进程（记录 pid + 启动标记），不误杀其它 Python。
 * - 不记录正文、查询与向量；只统计计数与耗时。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULT_CONFIG } from '../config.js';

export class EmbeddingClient {
  constructor(config = {}, options = {}) {
    this.config = {
      enabled: config.embeddingEnabled === true,
      keepAlive: config.embeddingKeepAlive === true,
      threads: Math.max(1, Number(config.embeddingThreads ?? 4)),
      // 以毫秒计时；允许测试用 0.05 秒级空闲释放，生产配置仍为 900 秒。
      idleMs: Math.max(50, Number(config.embeddingIdleSeconds ?? 900) * 1000),
      coldTimeoutMs: Math.max(1000, Number(config.embeddingColdTimeoutMs ?? 30000)),
      warmTimeoutMs: Math.max(500, Number(config.embeddingWarmTimeoutMs ?? 8000)),
      queueMax: Math.max(1, Number(config.embeddingQueueMax ?? 8)),
      maxFailures: Math.max(1, Number(config.embeddingMaxFailures ?? 3)),
      breakerMs: Math.max(10000, Number(config.embeddingBreakerMs ?? 600000)),
      python: String(config.embeddingPython ?? DEFAULT_CONFIG.embeddingPython),
      worker: String(config.embeddingWorker ?? DEFAULT_CONFIG.embeddingWorker),
      modelDir: String(config.embeddingModelDir ?? DEFAULT_CONFIG.embeddingModelDir),
    };
    this.logger = options.logger ?? null;
    this.onLifecycle = typeof options.onLifecycle === 'function' ? options.onLifecycle : null;
    this.expectedExitPid = 0;
    this.child = null;
    this.ownedPid = 0;
    this.seq = 0;
    this.pending = new Map(); // id -> {resolve, reject, timer}
    this.stdoutBuffer = '';
    this.inflight = 0;
    this.queue = [];
    this.ready = false;
    this.warm = false;
    this.failures = 0;
    this.breakerUntil = 0;
    this.lastError = '';
    this.idleTimer = null;
    this.starting = null;
    this.stats = {
      spawns: 0, requests: 0, ok: 0, failed: 0, timeouts: 0, cancels: 0,
      degraded: 0, idleReleases: 0, coldMs: 0, lastCallMs: 0, modelLoadMs: 0,
    };
    this.modelInfo = null;
    this.startedAt = 0;
    this.lastUsedAt = 0;
  }

  /** 是否可用（开关 + 熔断 + 模型文件在位）。 */
  available() {
    if (!this.config.enabled) return { ok: false, reason: 'disabled' };
    if (Date.now() < this.breakerUntil) return { ok: false, reason: 'breaker-open', until: this.breakerUntil, detail: this.lastError };
    if (!fs.existsSync(this.config.worker)) return { ok: false, reason: 'worker-missing' };
    if (!fs.existsSync(this.config.python)) return { ok: false, reason: 'python-missing' };
    if (!fs.existsSync(path.join(this.config.modelDir, 'model_int8.onnx'))) return { ok: false, reason: 'model-missing' };
    return { ok: true };
  }

  _notifyLifecycle() {
    try { this.onLifecycle?.(); } catch { /* 诊断回调失败不影响 embedding */ }
  }

  _scheduleIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.config.keepAlive) return;
    this.idleTimer = setTimeout(() => {
      if (this.inflight === 0) void this.release('idle');
    }, this.config.idleMs);
    this.idleTimer.unref?.();
  }

  async _ensure() {
    if (this.child && this.ready) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const verdict = this.available();
      if (!verdict.ok) throw Object.assign(new Error(`embedding unavailable: ${verdict.reason}`), { code: 'EMBED_UNAVAILABLE', reason: verdict.reason });
      const env = {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        FEIYU_EMBED_THREADS: String(this.config.threads),
        FEIYU_EMBED_MODEL_DIR: this.config.modelDir,
      };
      const child = spawn(this.config.python, [this.config.worker], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        env,
      });
      this.child = child;
      this.ownedPid = child.pid ?? 0;
      this.startedAt = Date.now();
      this.stdoutBuffer = '';
      this.stats.spawns += 1;
      this._notifyLifecycle();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this._onData(chunk));
      child.on('exit', (code, signal) => this._onExit(code, signal));
      child.on('error', (error) => this._onExit(null, String(error?.message ?? error)));
      // 等首条 health 决定就绪（模型在 worker 启动时加载）
      const health = await this._request({ op: 'health' }, this.config.coldTimeoutMs + 15000);
      this.ready = health?.ready === true;
      this.stats.modelLoadMs = Number(health?.load_ms ?? 0);
      try {
        this.modelInfo = await this._request({ op: 'info' }, this.config.warmTimeoutMs);
      } catch {
        this.modelInfo = null;
      }
      this.warm = true;
      return;
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  _onData(chunk) {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf('\n');
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line) this._dispatch(line);
      index = this.stdoutBuffer.indexOf('\n');
    }
  }

  _dispatch(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    this.inflight = Math.max(0, this.inflight - 1);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(Object.assign(new Error(msg?.error?.message ?? 'worker error'), { code: msg?.error?.code ?? 'WORKER_ERROR' }));
    this._drain();
  }

  _onExit(code, signal) {
    const pid = this.ownedPid;
    const expected = pid !== 0 && this.expectedExitPid === pid;
    if (expected) this.expectedExitPid = 0;
    this.child = null;
    this.ownedPid = 0;
    this.ready = false;
    this.warm = false;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(`worker exited (${code ?? signal})`), { code: 'WORKER_EXITED' }));
    }
    this.pending.clear();
    this.inflight = 0;
    // 主动 shutdown / idle release 不是异常，不计入熔断失败。
    if (pid && !expected) this._noteFailure(`worker-exit:${code ?? signal}`);
    this._notifyLifecycle();
    this._drain();
  }

  _noteFailure(reason) {
    this.failures += 1;
    this.lastError = reason;
    if (this.failures >= this.config.maxFailures) {
      this.breakerUntil = Date.now() + this.config.breakerMs;
      this.stats.degraded += 1;
      this._notifyLifecycle();
    }
  }

  _request(req, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.child) return reject(Object.assign(new Error('worker not running'), { code: 'WORKER_NOT_RUNNING' }));
      this.seq += 1;
      const id = this.seq;
      const timeout = Math.max(200, Number(timeoutMs) || this.config.warmTimeoutMs);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.inflight = Math.max(0, this.inflight - 1);
        this.stats.timeouts += 1;
        this._noteFailure('timeout');
        reject(Object.assign(new Error(`embedding timeout ${timeout}ms`), { code: 'EMBED_TIMEOUT' }));
        this._drain();
      }, timeout);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.inflight += 1;
      try {
        this.child.stdin.write(`${JSON.stringify({ id, ...req })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.inflight = Math.max(0, this.inflight - 1);
        reject(Object.assign(new Error(String(error?.message ?? error)), { code: 'WORKER_WRITE_FAILED' }));
      }
    });
  }

  _drain() {
    while (this.queue.length > 0 && this.inflight < 1) {
      const job = this.queue.shift();
      job();
    }
  }

  /** 串行执行（单 worker、单会话复用），队列上限保护。 */
  _enqueue(fn) {
    if (this.queue.length >= this.config.queueMax) {
      return Promise.reject(Object.assign(new Error('embedding queue full'), { code: 'EMBED_QUEUE_FULL' }));
    }
    return new Promise((resolve, reject) => {
      const job = () => {
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => this._drain());
      };
      this.queue.push(job);
      this._drain();
    });
  }

  /**
   * 批量向量化。
   * @returns {Promise<{vectors:number[][], dim:number, tokens:number, ms:number}>}
   */
  async embedBatch(texts, options = {}) {
    if (!Array.isArray(texts) || texts.length === 0) return { vectors: [], dim: 1024, tokens: 0, ms: 0 };
    if (!this.config.enabled) throw Object.assign(new Error('embedding disabled'), { code: 'EMBED_DISABLED' });
    return this._enqueue(async () => {
      const first = !this.warm;
      await this._ensure();
      const timeout = first ? this.config.coldTimeoutMs : this.config.warmTimeoutMs;
      const started = Date.now();
      this.stats.requests += 1;
      const result = await this._request({
        op: 'embed_batch',
        texts,
        batch_size: Math.max(1, Number(options.batchSize ?? Math.min(32, texts.length))),
      }, timeout);
      const ms = Date.now() - started;
      const recovered = this.failures > 0 || this.breakerUntil > 0;
      this.stats.ok += 1;
      this.stats.lastCallMs = ms;
      this.lastUsedAt = Date.now();
      this.failures = 0;
      this.breakerUntil = 0;
      this.lastError = '';
      if (first) this.stats.coldMs = ms;
      if (recovered) this._notifyLifecycle();
      this._scheduleIdle();
      const vectors = result.vectors ?? [];
      if (vectors.length !== texts.length) {
        this._noteFailure('length-mismatch');
        throw Object.assign(new Error('embedding length mismatch'), { code: 'EMBED_BAD_OUTPUT' });
      }
      for (const vector of vectors) {
        if (!Array.isArray(vector) || vector.length !== 1024) throw Object.assign(new Error('bad dim'), { code: 'EMBED_BAD_DIM' });
        let norm = 0;
        for (const value of vector) {
          if (!Number.isFinite(value)) throw Object.assign(new Error('non-finite'), { code: 'EMBED_BAD_VALUE' });
          norm += value * value;
        }
        norm = Math.sqrt(norm);
        if (norm < 0.5 || norm > 1.5) throw Object.assign(new Error('bad norm'), { code: 'EMBED_BAD_NORM' });
      }
      return { vectors, dim: result.dim ?? 1024, tokens: result.tokens ?? 0, ms, perTextMs: result.per_text_ms ?? 0 };
    });
  }

  async embedOne(text) {
    const result = await this.embedBatch([text], { batchSize: 1 });
    return result.vectors[0] ?? null;
  }

  /** 取消所有未完成请求（HMR/dispose 用）。 */
  cancelAll(reason = 'cancelled') {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(reason), { code: 'EMBED_CANCELLED' }));
    }
    this.pending.clear();
    this.inflight = 0;
    this.stats.cancels += 1;
    const queued = this.queue.splice(0);
    for (const job of queued) job();
  }

  /** 释放 worker（空闲或卸载）。只 kill 自己创建的进程。 */
  async release(reason = 'idle') {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    if (!child) return { released: false, reason };
    const pid = this.ownedPid;
    this.expectedExitPid = pid;
    this.cancelAll(`release:${reason}`);
    try {
      child.stdin.write(`${JSON.stringify({ id: -1, op: 'shutdown' })}\n`);
    } catch {
      // 忽略：可能已断开
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) { done = true; resolve(); }
      };
      child.once('exit', finish);
      const timer = setTimeout(() => {
        try {
          if (pid && child && !child.killed) child.kill();
        } catch {
          // 忽略
        }
        finish();
      }, 3000);
      timer.unref?.();
    });
    this.child = null;
    this.ownedPid = 0;
    this.ready = false;
    this.warm = false;
    if (reason === 'idle') this.stats.idleReleases += 1;
    this._notifyLifecycle();
    return { released: true, reason, pid };
  }

  /** 诊断信息（不含正文/向量）。 */
  diagnostics() {
    const verdict = this.available();
    return {
      enabled: this.config.enabled,
      available: verdict.ok,
      reason: verdict.ok ? null : verdict.reason,
      model: this.modelInfo?.model_file ?? path.basename(path.join(this.config.modelDir, 'model_int8.onnx')),
      modelSha256_16: this.modelInfo?.model_sha256_16 ?? null,
      dim: this.modelInfo?.dim ?? 1024,
      pooling: this.modelInfo?.pooling ?? 'cls+l2',
      threads: this.config.threads,
      pid: this.ownedPid || null,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      lastUsedAt: this.lastUsedAt ? new Date(this.lastUsedAt).toISOString() : null,
      idleMs: this.config.idleMs,
      keepAlive: this.config.keepAlive,
      queue: this.queue.length,
      inflight: this.inflight,
      failures: this.failures,
      breakerUntil: this.breakerUntil ? new Date(this.breakerUntil).toISOString() : null,
      lastError: this.lastError,
      stats: { ...this.stats },
    };
  }
}

/** 内容哈希：用于索引增量判断（不含正文本身）。 */
export function contentHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 32);
}
