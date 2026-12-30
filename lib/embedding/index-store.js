/**
 * 生产向量索引（精确余弦，无外部向量库）。
 *
 * 目录：<memoryDir>/vectors/<modelTag>/
 *   manifest.json  模型/维度/分块规则/版本/统计
 *   index.json     条目表（source+id+chunk → 槽位、内容哈希、状态、时间）
 *   vectors.bin    float32 LE 连续存储（按槽位顺序）
 *
 * 内存模型：this.vectors 是 Float32Array[]（每个元素一条向量），
 * chunks 里存 slot 下标；落盘时按 slot 顺序压平。
 *
 * 关键约束：临时目录生成 → 校验 → 原子替换；变更只重算 contentHash 变化项；
 * 删除即从内存与磁盘移除；载入失败即隔离为 .corrupt-<ts> 并降级。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { contentHash } from './client.js';

export const DEFAULT_DIM = 1024;
export const CHUNK_CHARS = 420;
export const CHUNK_OVERLAP = 60;
export const CHUNK_VERSION = 'c3';   // v2.3.2：取消总块数截断；所有路径统一按长度完整分块

/**
 * 长文本分块：按句切、带重叠、稳定块序，不限制正文总块数，杜绝静默截断。
 * 批次大小只应限制 embedding 单次请求规模，不参与本函数的分块决策。
 */
export function chunkText(text, options = {}) {
  const source = String(text ?? '').trim();
  if (!source) return [];
  const size = Math.max(120, Number(options.chunkChars ?? CHUNK_CHARS));
  const overlap = Math.max(0, Math.min(size / 2, Number(options.overlap ?? CHUNK_OVERLAP)));
  if (source.length <= size) return [source];
  const parts = [];
  let start = 0;
  while (start < source.length) {
    let end = Math.min(source.length, start + size);
    if (end < source.length) {
      const slice = source.slice(start, end);
      const cut = Math.max(
        slice.lastIndexOf('。'), slice.lastIndexOf('\n'), slice.lastIndexOf('；'),
        slice.lastIndexOf('！'), slice.lastIndexOf('？'), slice.lastIndexOf('，'),
      );
      if (cut > size * 0.5) end = start + cut + 1;
    }
    const part = source.slice(start, end).trim();
    if (part) parts.push(part);
    if (end >= source.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return parts;
}

const keyOf = (source, id, chunk) => `${source}:${id}:${chunk}`;

export class VectorIndex {
  constructor(options = {}) {
    this.dir = options.dir;
    this.logger = options.logger ?? null;
    this.modelTag = String(options.modelTag ?? 'bge-m3-onnx-int8');
    this.dim = Number(options.dim ?? DEFAULT_DIM);
    this.modelVersion = String(options.modelVersion ?? 'v1');
    this.chunks = new Map(); // key -> {source,id,chunk,total,hash,slot,ts,status}
    this.vectors = []; // Float32Array[]（每个 slot 一条）
    this.loaded = false;
    this.status = { ok: false, reason: 'not-loaded', entries: 0, chunks: 0, bytes: 0, updatedAt: null };
    this.dirty = false;
    this.saveTimer = null;
    this.writeChain = Promise.resolve();
  }

  get manifestPath() { return path.join(this.dir, 'manifest.json'); }
  get indexPath() { return path.join(this.dir, 'index.json'); }
  get binPath() { return path.join(this.dir, 'vectors.bin'); }

  async load() {
    try {
      const manifest = JSON.parse(await fsp.readFile(this.manifestPath, 'utf8'));
      const index = JSON.parse(await fsp.readFile(this.indexPath, 'utf8'));
      if (!manifest || !Array.isArray(index?.chunks)) throw new Error('index-missing');
      if (Number(manifest.dim) !== this.dim) throw new Error(`dim-mismatch:${manifest.dim}`);
      if (String(manifest.modelVersion) !== this.modelVersion) throw new Error(`model-version-mismatch:${manifest.modelVersion}`);
      if (String(manifest.chunkVersion) !== CHUNK_VERSION) throw new Error(`chunk-version-mismatch:${manifest.chunkVersion}`);
      const buffer = await fsp.readFile(this.binPath);
      const flat = new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));
      if (flat.length < index.chunks.length * this.dim) throw new Error('bin-too-short');
      const chunks = new Map();
      const vectors = [];
      for (const row of index.chunks) {
        const slot = Number(row.slot ?? 0);
        if (!Number.isInteger(slot) || (slot + 1) * this.dim > flat.length) throw new Error('slot-out-of-range');
        const vector = flat.slice(slot * this.dim, (slot + 1) * this.dim);
        let norm = 0;
        for (const value of vector) norm += value * value;
        norm = Math.sqrt(norm);
        if (!Number.isFinite(norm) || norm < 0.5 || norm > 1.5) throw new Error('bad-vector-norm');
        chunks.set(keyOf(row.source, row.id, row.chunk ?? 0), { ...row, slot });
        vectors.push(vector);
      }
      this.chunks = chunks;
      this.vectors = vectors;
      this.loaded = true;
      this.status = {
        ok: true, reason: null,
        entries: new Set([...chunks.values()].map((row) => `${row.source}:${row.id}`)).size,
        chunks: chunks.size, bytes: buffer.byteLength, updatedAt: index.builtAt ?? manifest.builtAt ?? null,
        modelTag: this.modelTag, modelVersion: this.modelVersion, dim: this.dim,
      };
      return this.status;
    } catch (error) {
      this.loaded = false;
      if (error?.code === 'ENOENT') {
        this.status = { ok: false, reason: 'absent', entries: 0, chunks: 0, bytes: 0, updatedAt: null };
      } else {
        await this.isolate(String(error?.message ?? error));
        this.status = { ok: false, reason: `corrupt:${String(error?.message ?? error).slice(0, 80)}`, entries: 0, chunks: 0, bytes: 0, updatedAt: null };
      }
      return this.status;
    }
  }

  /** 损坏索引隔离，避免反复读到坏数据。 */
  async isolate(reason) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = `${this.dir}.corrupt-${stamp}`;
    try {
      await fsp.rename(this.dir, target);
      this.logger?.warn?.(`向量索引已隔离：${path.basename(target)}（${String(reason).slice(0, 80)}）`);
    } catch {
      // 隔离失败不影响主流程
    }
  }

  keysFor(source, id) {
    const prefix = `${source}:${id}:`;
    const out = [];
    for (const key of this.chunks.keys()) if (key.startsWith(prefix)) out.push(key);
    return out;
  }

  has(source, id, hash, status) {
    const keys = this.keysFor(source, id);
    if (keys.length === 0) return false;
    return keys.every((key) => {
      const row = this.chunks.get(key);
      if (!row || row.hash !== hash) return false;
      return status === undefined || row.status === status;
    });
  }

  /** 新增/替换某条目的全部分块。 */
  put(source, id, hash, vectors, meta = {}) {
    this.remove(source, id);
    vectors.forEach((vector, index) => {
      const slot = this.vectors.length;
      this.chunks.set(keyOf(source, id, index), {
        source, id, chunk: index, total: vectors.length, hash, slot,
        ts: meta.ts ?? new Date().toISOString(), status: meta.status ?? 'current',
      });
      this.vectors.push(Float32Array.from(vector));
    });
    this.dirty = true;
  }

  remove(source, id) {
    const keys = this.keysFor(source, id);
    if (keys.length === 0) return 0;
    for (const key of keys) this.chunks.delete(key);
    this.dirty = true;
    return keys.length;
  }

  /** 压实：按 chunks 顺序重排 slot，丢弃孤立向量。 */
  compact() {
    const rows = [...this.chunks.values()];
    const flat = new Float32Array(rows.length * this.dim);
    let slot = 0;
    for (const row of rows) {
      const vector = this.vectors[row.slot];
      if (vector) flat.set(vector, slot * this.dim);
      row.slot = slot;
      slot += 1;
    }
    this.vectors = [];
    for (let i = 0; i < slot; i += 1) this.vectors.push(flat.slice(i * this.dim, (i + 1) * this.dim));
    this.dirty = true;
    return { chunks: slot, floats: slot * this.dim };
  }

  /** 精确余弦检索（全量扫描），同时合并同一条目的多个分块。 */
  search(queryVector, options = {}) {
    if (!this.loaded || this.chunks.size === 0) return [];
    const topK = Math.max(1, Number(options.topK ?? 30));
    const minSim = Number(options.minSim ?? 0.3);
    const best = new Map();
    for (const row of this.chunks.values()) {
      if (options.accept && !options.accept(row)) continue;
      const vector = this.vectors[row.slot];
      if (!vector) continue;
      let sum = 0;
      for (let i = 0; i < this.dim; i += 1) sum += queryVector[i] * vector[i];
      if (sum < minSim) continue;
      const key = `${row.source}:${row.id}`;
      const previous = best.get(key);
      if (!previous || sum > previous.sim) best.set(key, { source: row.source, id: row.id, chunk: row.chunk ?? 0, sim: sum, hash: row.hash });
    }
    return [...best.values()].sort((a, b) => b.sim - a.sim).slice(0, topK);
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 1500);
    this.saveTimer.unref?.();
  }

  async save() {
    if (!this.dirty) return;
    this.writeChain = this.writeChain
      .then(() => this._writeAtomic(this.dir))
      .catch((error) => this.logger?.warn?.(`向量索引写入失败：${String(error?.message ?? error).slice(0, 100)}`));
    return this.writeChain;
  }

  async _writeAtomic(targetDir) {
    this.compact();
    const rows = [...this.chunks.values()];
    const flat = new Float32Array(rows.length * this.dim);
    rows.forEach((row, index) => flat.set(this.vectors[row.slot], index * this.dim));
    await fsp.mkdir(targetDir, { recursive: true });
    const builtAt = new Date().toISOString();
    const out = rows.map((row) => ({ source: row.source, id: row.id, chunk: row.chunk ?? 0, total: row.total ?? 1, hash: row.hash, slot: row.slot, ts: row.ts, status: row.status }));
    await fsp.writeFile(path.join(targetDir, 'vectors.bin'), Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength));
    await fsp.writeFile(path.join(targetDir, 'index.json'), JSON.stringify({ version: 1, dim: this.dim, builtAt, chunks: out }), 'utf8');
    await fsp.writeFile(path.join(targetDir, 'manifest.json'), JSON.stringify({
      version: 1, modelTag: this.modelTag, modelVersion: this.modelVersion, dim: this.dim,
      chunkVersion: CHUNK_VERSION, chunkChars: CHUNK_CHARS, overlap: CHUNK_OVERLAP,
      builtAt, entries: new Set(out.map((row) => `${row.source}:${row.id}`)).size, chunks: out.length,
      bytes: flat.byteLength,
    }, null, 2), 'utf8');
    this.dirty = false;
    this.loaded = true;
    this.status = {
      ok: true, reason: null,
      entries: new Set(out.map((row) => `${row.source}:${row.id}`)).size,
      chunks: out.length, bytes: flat.byteLength, updatedAt: builtAt,
      modelTag: this.modelTag, modelVersion: this.modelVersion, dim: this.dim,
    };
    if (path.resolve(targetDir) !== path.resolve(this.dir)) return this.status;
    return this.status;
  }

  /**
   * 首次建库：临时目录生成 → 校验 → 原子切换。
   */
  async buildAtomically(items, embed, options = {}) {
    const tmpDir = `${this.dir}.building-${Date.now()}`;
    const builder = new VectorIndex({ dir: tmpDir, modelTag: this.modelTag, modelVersion: this.modelVersion, dim: this.dim, logger: this.logger });
    const batch = Math.max(1, Number(options.batchSize ?? 16));
    const pending = [];
    for (const item of items) {
      const parts = chunkText(item.text);
      const hash = contentHash(item.text);
      parts.forEach((part, index) => pending.push({ ...item, chunk: index, total: parts.length, part, hash }));
    }
    const started = Date.now();
    for (let i = 0; i < pending.length; i += batch) {
      const slice = pending.slice(i, i + batch);
      const vectors = await embed(slice.map((row) => row.part));
      if (!Array.isArray(vectors) || vectors.length !== slice.length) throw new Error('build-length-mismatch');
      slice.forEach((row, index) => {
        const vector = vectors[index];
        if (!Array.isArray(vector) || vector.length !== this.dim) throw new Error('build-bad-dim');
        builder.chunks.set(keyOf(row.source, row.id, row.chunk), {
          source: row.source, id: row.id, chunk: row.chunk, total: row.total, hash: row.hash,
          slot: builder.vectors.length, ts: new Date().toISOString(), status: row.status ?? 'current',
        });
        builder.vectors.push(Float32Array.from(vector));
      });
      options.onProgress?.({ done: Math.min(pending.length, i + slice.length), total: pending.length });
    }
    if (builder.chunks.size === 0) throw new Error('build-empty');
    builder.dirty = true;
    await builder._writeAtomic(tmpDir);
    // 校验：重新按目标版本读一遍
    const verify = new VectorIndex({ dir: tmpDir, modelTag: this.modelTag, modelVersion: this.modelVersion, dim: this.dim });
    const checked = await verify.load();
    if (!checked.ok) throw new Error(`build-verify:${checked.reason}`);
    const backup = `${this.dir}.old-${Date.now()}`;
    if (fs.existsSync(this.dir)) await fsp.rename(this.dir, backup);
    await fsp.rename(tmpDir, this.dir);
    await fsp.rm(backup, { recursive: true, force: true }).catch(() => {});
    await this.load();
    return { ...this.status, buildMs: Date.now() - started };
  }
}
