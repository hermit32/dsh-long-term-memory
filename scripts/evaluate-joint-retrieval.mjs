#!/usr/bin/env node
/** 2C4.1 联合检索评估：关键词 + 本地语义 + Flash 辅助筛选（真实账号模型，仅输出ID/指标）。 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MemoryStore } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { MemoirStore } from '../lib/memoir.js';
import { tokenize } from '../lib/search.js';
import { searchUnified } from '../lib/unified.js';
import { VectorIndex } from '../lib/embedding/index-store.js';
import { EmbeddingClient } from '../lib/embedding/client.js';
import { AssistedRetrieval, buildSafeCandidatePool, DEFAULT_ASSISTED_OPTIONS } from '../lib/assisted-retrieval.js';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { createAccountLlm, ACCOUNT_MODEL } from './account-llm.mjs';

const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const V2 = process.argv[2] || path.join(WORKSPACE, '.dsh', 'memories-feiyu');
const TEST_SET = process.argv[3] || path.join(WORKSPACE, 'retrieval-testset-v2.json');
const OUT = process.argv[4] || path.join(WORKSPACE, 'retrieval-evaluation-joint.json');

const testSet = JSON.parse(fs.readFileSync(TEST_SET, 'utf8')).items;
const store = new MemoryStore({ memoryDir: V2, now: () => new Date() });
await store.init();
const core = new FloatingCore({ memoryDir: V2 });
await core.init();
const memoir = new MemoirStore({ memoryDir: V2 });
await memoir.init();
const corpus = {
  summaryText: await store.readSummary(),
  entries: await store.listActive(),
  archived: await store.listArchived(),
  memoir: await memoir.list(),
  core: core.list(),
  forbiddenSketches: typeof store.forbiddenSketches === 'function' ? store.forbiddenSketches() : [],
};
const searchOptions = {
  minScore: 2, candidatesMax: 30, injectMax: 12, relatedDepth: 2, historyBoost: 1.6,
  maxBytes: 24000, maxTokens: 6000, detailChars: 420, allowSuperseded: false,
  forbiddenSketches: corpus.forbiddenSketches,
};
function idsOf(items) { return (items ?? []).map((item) => String(item.id)); }
function makeQuery(text) {
  return { primary: text, tokens: tokenize(text), contextTokens: [], historyIntent: false, reasons: [] };
}

// 先建立语义向量（批处理），避免每条重复启动 worker。
const index = new VectorIndex({ dir: path.join(V2, 'vectors'), dim: 1024, modelTag: 'bge-m3-onnx-int8', modelVersion: 'v1' });
const loaded = await index.load();
if (!loaded?.ok) throw new Error(`vector index load failed: ${loaded?.reason ?? 'unknown'}`);
const embeddingClient = new EmbeddingClient({
  embeddingEnabled: true, embeddingThreads: 4, embeddingIdleSeconds: 900, embeddingColdTimeoutMs: 30000, embeddingWarmTimeoutMs: 8000,
  embeddingPython: DEFAULT_CONFIG.embeddingPython,
  embeddingWorker: DEFAULT_CONFIG.embeddingWorker,
  embeddingModelDir: DEFAULT_CONFIG.embeddingModelDir,
});
const queries = testSet.map((item) => item.query);
const embedded = await embeddingClient.embedBatch(queries, { batchSize: 16 });
const vectors = embedded.vectors ?? [];
if (vectors.length !== queries.length) throw new Error(`embedding length ${vectors.length}/${queries.length}`);

const account = createAccountLlm({ model: ACCOUNT_MODEL, timeoutMs: 60000 });
const usageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, requests: 0 };

function addUsage(usage) {
  usageTotals.requests += 1;
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens']) {
    usageTotals[key] += Number(usage?.[key] ?? 0) || 0;
  }
}
function makeCallModel() {
  return async (system, text, options = {}) => {
    const result = await account.call({
      system, prompt: text, maxTokens: Math.min(2048, Number(options.maxTokens ?? 1024) || 1024),
      effort: String(options.reasoningEffort ?? 'off'),
    });
    addUsage(result.usage);
    return {
      text: String(result.text ?? ''),
      usage: {
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
        cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
      },
    };
  };
}

const rows = [];
async function evaluateOne(item, vectorHits) {
  const query = makeQuery(item.query);
  const keyword = searchUnified({ query, corpus, options: searchOptions });
  const fused = searchUnified({
    query, corpus,
    options: { ...searchOptions, vectorHits, vectorFusion: true, fusion: { vectorOnlyMin: 0.62 } },
  });
  const pool = buildSafeCandidatePool({
    query, corpus, vectorHits,
    options: {
      ...DEFAULT_ASSISTED_OPTIONS,
      poolMax: 30, maxSelect: 12, minScore: 2, historyBoost: 1.6,
      vectorOnlyMin: 0.62, minVectorSim: 0.30, allowSuperseded: false,
      forgetSimilarityThreshold: 0.55, now: Date.now(),
    },
  }).pool;
  let assisted = null;
  let assistedError = '';
  try {
    const instance = new AssistedRetrieval({
      ...DEFAULT_ASSISTED_OPTIONS,
      triggerMode: 'always', poolMax: 30, maxSelect: 12, timeoutMs: 15000, maxConcurrent: 1,
      maxOutputTokens: 1024, reasoningEffort: 'off', callModel: makeCallModel(),
    });
    const poolById = new Map(pool.map((row) => [row.id, row]));
    assisted = await instance.evaluate({
      sessionId: 'joint-eval', requestKey: item.id, query, pool,
      localItems: fused.items, signal: undefined, isCurrent: () => true,
      revalidate: async (ids) => ids.map((id) => poolById.get(id)).filter(Boolean),
    });
  } catch (error) { assistedError = String(error?.message ?? error); }
  const assistedItems = assisted && Array.isArray(assisted.items) ? assisted.items : [];
  const expected = item.expectedFactIds ?? [];
  const hit = (list) => expected.length > 0 && expected.some((id) => list.includes(id));
  const allHit = (list) => expected.length > 0 && expected.every((id) => list.includes(id));
  return {
    id: item.id, scenario: item.scenario, expected,
    keywordIds: idsOf(keyword.items),
    fusedIds: idsOf(fused.items),
    assistedIds: idsOf(assistedItems),
    assistedMode: assisted?.mode ?? 'error',
    assistedReason: assisted?.reason ?? assistedError,
    poolSize: pool.length,
    poolExpected: expected.filter((id) => pool.some((row) => row.id === id)).length,
    keywordAny: hit(idsOf(keyword.items)), keywordAll: allHit(idsOf(keyword.items)),
    fusedAny: hit(idsOf(fused.items)), fusedAll: allHit(idsOf(fused.items)),
    assistedAny: hit(idsOf(assistedItems)), assistedAll: allHit(idsOf(assistedItems)),
  };
}

const started = performance.now();
for (let offset = 0; offset < testSet.length; offset += 4) {
  const batch = testSet.slice(offset, offset + 4);
  const results = await Promise.all(batch.map((item, batchIndex) => {
    const absolute = offset + batchIndex;
    const raw = index.search(vectors[absolute], { topK: 30, minSim: 0.30 });
    const map = new Map();
    for (const hit of raw) map.set(`${hit.source}:${hit.id}`, hit);
    return evaluateOne(item, map);
  }));
  rows.push(...results);
  if (offset % 40 === 0) console.log(JSON.stringify({ progress: rows.length, total: testSet.length, usage: usageTotals }));
}
try { await embeddingClient.shutdown?.(); } catch { /* ignore */ }

function scenarioStats(key) {
  const scenarios = [...new Set(rows.map((row) => row.scenario))];
  const out = {};
  for (const scenario of scenarios) {
    const group = rows.filter((row) => row.scenario === scenario);
    const evaluable = group.filter((row) => scenario !== 'no_relevant');
    out[scenario] = {
      n: group.length,
      anyRate: evaluable.length ? Math.round(evaluable.filter((row) => row[`${key}Any`]).length / evaluable.length * 1000) / 10 : null,
      allRate: evaluable.length ? Math.round(evaluable.filter((row) => row[`${key}All`]).length / evaluable.length * 1000) / 10 : null,
      noRelevantHit: scenario === 'no_relevant' ? group.filter((row) => row[`${key}Ids`].length > 0).length : undefined,
    };
  }
  return out;
}
function overall(key) {
  const evaluable = rows.filter((row) => row.scenario !== 'no_relevant');
  const noRelevant = rows.filter((row) => row.scenario === 'no_relevant');
  return {
    evaluable: evaluable.length,
    anyRate: Math.round(evaluable.filter((row) => row[`${key}Any`]).length / evaluable.length * 1000) / 10,
    allRate: Math.round(evaluable.filter((row) => row[`${key}All`]).length / evaluable.length * 1000) / 10,
    noRelevantHit: noRelevant.filter((row) => row[`${key}Ids`].length > 0).length,
  };
}
const modes = {};
for (const row of rows) modes[row.assistedMode] = (modes[row.assistedMode] ?? 0) + 1;
const summary = {
  generatedAt: new Date().toISOString(), testSet: testSet.length, elapsedMs: Math.round(performance.now() - started),
  usage: usageTotals,
  keyword: overall('keyword'), fused: overall('fused'), assisted: overall('assisted'),
  keywordByScenario: scenarioStats('keyword'), fusedByScenario: scenarioStats('fused'), assistedByScenario: scenarioStats('assisted'),
  assistedModes: modes,
  poolExpectedCoverage: Math.round(rows.filter((row) => row.poolExpected > 0).length / Math.max(1, rows.filter((row) => row.expected.length > 0).length) * 1000) / 10,
};
const detailed = { summary, rows: rows.map((row) => ({ ...row, query: undefined })) };
await fs.promises.writeFile(OUT, JSON.stringify(detailed, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
