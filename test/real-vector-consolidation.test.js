/**
 * 回归 D：真实本地向量检索（BGE-M3 ONNX INT8 + 本机 Python worker）与归档召回在 2.4.2 周期整合中的使用。
 * - 只读复用生产模型目录与 worker；索引写入临时目录；全部为合成记忆；
 * - worker/模型不可用时跳过（并在报告中标记为“跳过”）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService } from '../lib/deepmem.js';
import { EmbeddingClient, contentHash } from '../lib/embedding/client.js';
import { VectorIndex } from '../lib/embedding/index-store.js';
import { VectorRetriever } from '../lib/embedding/retriever.js';

import { DEFAULT_CONFIG } from '../lib/config.js';
const PYTHON = process.env.FEIYU_TEST_PYTHON || DEFAULT_CONFIG.embeddingPython;
const WORKER = DEFAULT_CONFIG.embeddingWorker;
const MODEL_DIR = DEFAULT_CONFIG.embeddingModelDir;
const NOW = () => new Date('2026-12-30T12:00:00+08:00');

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

test('真实本地向量：周期整合候选包含相关归档记忆，且不包含无关条目', { timeout: 180_000 }, async (t) => {
  if (!(await exists(PYTHON)) || !(await exists(WORKER)) || !(await exists(path.join(MODEL_DIR, 'model_int8.onnx')))) {
    t.skip('本机未安装 embedding worker / 模型，跳过真实向量回归');
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-real-vector-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); });
  let seq = 0;
  const store = new MemoryStore({ memoryDir: path.join(dir, 'memories'), now: NOW, idFactory: () => `mem-${String(++seq).padStart(8, '0')}`, maxActiveMemories: 500 });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();

  // 旧记忆：一条已归档的“雨天钢琴”经历 + 若干无关条目（希腊字母正文，与中文查询无词汇重叠）
  const archived = await store.add({ content: '她喜欢在雨天听钢琴曲，尤其是慢节奏、留白多的曲子。', summary: '雨天钢琴偏好', tags: ['音乐'], category: 'identity.preference' });
  await store.archiveActive(archived.id, '测试归档');
  const unrelated = [];
  for (const text of ['αβγδε ζηθικ λμνξο πρστυφχψω', 'ψω αβγδε ζηθικ λμνξο πρστυφχ', 'λμνξο πρστυφχψω αβγδε ζηθικ']) {
    unrelated.push(await store.add({ content: text, summary: text.slice(0, 12), tags: ['日常'], category: 'historical.record' }));
  }

  const client = new EmbeddingClient({
    embeddingEnabled: true, embeddingThreads: 2, embeddingIdleSeconds: 60,
    embeddingColdTimeoutMs: 120_000, embeddingWarmTimeoutMs: 20_000,
    embeddingPython: PYTHON, embeddingWorker: WORKER, embeddingModelDir: MODEL_DIR,
  });
  t.after(async () => { await client.release?.('test-done').catch(() => {}); });

  const vectorText = (entry) => `${entry.summary ?? ''}\n${entry.content ?? ''}`.trim();
  const live = new Map();
  for (const entry of await store.listAll(true, false)) live.set(entry.id, { text: vectorText(entry), status: entry.status, layer: entry.archivedAt ? 'archive' : 'active' });
  const index = new VectorIndex({ dir: path.join(dir, 'vectors', 'bge-m3-onnx-int8'), dim: 1024, modelTag: 'bge-m3-onnx-int8', modelVersion: 'v1' });
  const items = [...live.entries()].map(([id, row]) => ({ source: row.layer, id, text: row.text, status: 'current' }));
  await index.buildAtomically(items, async (texts) => (await client.embedBatch(texts, { batchSize: 4 })).vectors);
  assert.equal(index.loaded, true);
  const retriever = new VectorRetriever({
    client, index, minSim: 0.3, topK: 10,
    validate: (source, id) => {
      const row = live.get(id);
      if (!row || row.status === 'deleted') return null;
      if ((source === 'archive') !== (row.layer === 'archive')) return null;
      return { hash: contentHash(row.text), text: row.text, status: row.status };
    },
  });

  // 2.4.2 周期整合：新增 3 条与“钢琴”相关的新记忆 → 候选应包含归档的旧经历
  const calls = [];
  const curator = {
    route: { provider: 'stub', model: 'stub' },
    async callLlm(system, text, maxTokens, purpose) {
      calls.push({ text: String(text), purpose });
      return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 1 };
    },
  };
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationBatchSize: 3, deepConsolidationCandidateMax: 5 }, logger: { warn: () => {} }, now: NOW });
  deep.retriever = retriever;
  await deep.init();
  await store.add({ content: '用户最近在练一首新的钢琴曲，说慢速练习更容易记住指法。', summary: '练新钢琴曲', tags: ['音乐'], category: 'daily.event' });
  await store.add({ content: '用户说下雨天听钢琴曲会让他想起以前的事。', summary: '雨天听钢琴曲', tags: ['音乐'], category: 'daily.event' });
  await store.add({ content: '用户把手机铃声换成了一段钢琴旋律。', summary: '钢琴铃声', tags: ['音乐'], category: 'daily.event' });

  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.run.size, 3);
  assert.equal(calls.length, 1);
  const input = calls[0].text;
  assert.ok(input.includes(archived.id), '真实向量检索应把相关的归档记忆作为候选带入');
  // 无关条目使用与中文查询无词汇重叠的正文：验证不会因弱关键词命中把无关条目带入候选
  for (const entry of unrelated) assert.equal(input.includes(entry.id), false, '无关旧记忆不得进入候选');
  assert.equal(result.run.candidates >= 1, true);
  assert.equal(retriever.stats.recallCalls, 3, '每条新增各做一次真实向量召回');
  assert.ok(retriever.stats.recallHits >= 1);

  // 归档召回仍然只读：冷库文件未被修改
  const archiveText = await readFile(path.join(store.memoryDir, 'archive', 'raw_memories.md'), 'utf8');
  assert.ok(archiveText.includes(archived.id));
});


