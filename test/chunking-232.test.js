/**
 * v2.3.2：长文本分块完整覆盖（全量与增量）+ 重载后头/中/尾检索。
 * 期望覆盖由独立的区间覆盖算法验证，不使用 chunkText 反推期望块数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chunkText, VectorIndex, CHUNK_VERSION } from '../lib/embedding/index-store.js';
import { VectorRetriever } from '../lib/embedding/retriever.js';

const MARKERS = ['HEADMARK_232', 'MIDMARK_232', 'TAILMARK_232'];

function uniqueText(minChars) {
  const tokens = [];
  let i = 0;
  let length = 0;
  while (length < minChars + 200) {
    const token = `T${String(i).padStart(6, '0')}`;
    tokens.push(token);
    length += token.length + 1;
    i += 1;
  }
  tokens[0] = MARKERS[0];
  tokens[Math.floor(tokens.length / 2)] = MARKERS[1];
  tokens[tokens.length - 1] = MARKERS[2];
  return tokens.join(' ');
}

/** 独立覆盖：每个 chunk 必须能在原文中找到唯一起点；合并区间后检查全部非空白字符。 */
function assertIndependentCoverage(source, chunks, label) {
  const covered = new Uint8Array(source.length);
  for (const chunk of chunks) {
    const start = source.indexOf(chunk);
    assert.ok(start >= 0, `${label}: chunk 不是原文子串`);
    assert.equal(source.indexOf(chunk, start + 1), -1, `${label}: chunk 无法唯一定位`);
    for (let i = start; i < start + chunk.length; i += 1) covered[i] = 1;
  }
  let total = 0;
  let hit = 0;
  for (let i = 0; i < source.length; i += 1) {
    if (/\s/.test(source[i])) continue;
    total += 1;
    if (covered[i]) hit += 1;
  }
  assert.equal(hit, total, `${label}: 非空白字符覆盖率 ${hit}/${total}`);
  for (const marker of MARKERS) {
    const pos = source.indexOf(marker);
    assert.ok(pos >= 0, `${label}: 原文缺少 ${marker}`);
    assert.ok(covered.slice(pos, pos + marker.length).every((v) => v === 1), `${label}: ${marker} 未被覆盖`);
  }
  return { chars: source.length, chunks: chunks.length, coverage: hit / total };
}

function markerVector(text) {
  const v = [0.01, 0.01, 0.01, 0.01];
  if (text.includes(MARKERS[0])) v[0] = 1;
  if (text.includes(MARKERS[1])) v[1] = 1;
  if (text.includes(MARKERS[2])) v[2] = 1;
  if (v[0] === 1 || v[1] === 1 || v[2] === 1) v[3] = 0;
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

async function assertReloadedMarkers(dir, label) {
  const reloaded = new VectorIndex({ dir, dim: 4, modelTag: 'chunk-audit', modelVersion: 'v1' });
  const status = await reloaded.load();
  assert.equal(status.ok, true, `${label}: 重载必须成功`);
  for (const marker of MARKERS) {
    const query = markerVector(marker);
    const hits = reloaded.search(query, { topK: 3, minSim: 0.97 });
    assert.ok(hits.length >= 1, `${label}: 重载后 ${marker} 不能检索到`);
    assert.ok(hits[0].sim > 0.98, `${label}: ${marker} 相似度 ${hits[0].sim}`);
  }
}

test('长文本全量与增量路径完整覆盖，并在重载后可检索头/中/尾标记', async (t) => {
  assert.equal(CHUNK_VERSION, 'c3');
  const root = await mkdtemp(path.join(os.tmpdir(), 'feiyu-chunk-232-'));
  t.after(async () => rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}));
  for (const size of [3000, 30166, 40000]) {
    const text = uniqueText(size);
    assert.ok(text.length >= size);
    const chunks = chunkText(text);
    const coverage = assertIndependentCoverage(text, chunks, `size=${size}`);
    assert.ok(chunks.length > (size >= 30000 ? 40 : 3), `size=${size} 块数 ${chunks.length}`);
    assert.equal(coverage.coverage, 1);

    // 全量建库 + 重新载入
    const fullDir = path.join(root, `full-${size}`);
    const fullIndex = new VectorIndex({ dir: fullDir, dim: 4, modelTag: 'chunk-audit', modelVersion: 'v1' });
    const built = await fullIndex.buildAtomically(
      [{ source: 'active', id: 'mem-00000001', text, status: 'current' }],
      async (items) => items.map(markerVector),
      { batchSize: 16 },
    );
    assert.equal(built.ok, true);
    assert.equal(built.chunks, chunks.length, `size=${size} 全量块数必须等于完整覆盖率结果`);
    await assertReloadedMarkers(fullDir, `full-${size}`);

    // 增量维护 + 重新载入（先建一个短 seed，再走 retriever.drain）
    const incDir = path.join(root, `inc-${size}`);
    const incIndex = new VectorIndex({ dir: incDir, dim: 4, modelTag: 'chunk-audit', modelVersion: 'v1' });
    await incIndex.buildAtomically(
      [{ source: 'active', id: 'mem-00000000', text: 'seed', status: 'current' }],
      async (items) => items.map(markerVector),
      { batchSize: 16 },
    );
    const client = { config: { enabled: true }, async embedBatch(items) { return { vectors: items.map(markerVector) }; } };
    const retriever = new VectorRetriever({ client, index: incIndex, batchSize: 16 });
    retriever.enqueue({ op: 'upsert', source: 'active', id: 'mem-00000002', text, status: 'current' });
    const drained = await retriever.drain(Number.MAX_SAFE_INTEGER);
    assert.equal(drained.remaining, 0);
    assert.equal([...incIndex.chunks.values()].filter((row) => row.id === 'mem-00000002').length, chunks.length, `size=${size} 增量块数必须完整`);
    await incIndex.save();
    await assertReloadedMarkers(incDir, `inc-${size}`);
  }
});
