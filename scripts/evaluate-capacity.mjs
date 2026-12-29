#!/usr/bin/env node
/** 2C4.1 容量对比：500/1000/2200 活跃记忆 + 浮动核心 15 条实验。 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MemoryStore, RAW_HEADER } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { buildSnapshot } from '../lib/injection.js';
import { searchMemories } from '../lib/search.js';

const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const V2 = process.argv[2] || path.join(WORKSPACE, '.dsh', 'memories-feiyu');
const TEST_SET = process.argv[3] || path.join(WORKSPACE, 'retrieval-testset-v2.json');
const OUT = process.argv[4] || path.join(WORKSPACE, 'capacity-tests');
const CORE15_FILE = process.env.DSH_MEMORY_CORE15_FILE || path.join(OUT, 'v2-core15.json');
await fs.promises.mkdir(OUT, { recursive: true });

function blocksOf(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const blocks = []; let current = null;
  for (const line of lines) {
    if (line.startsWith('## mem-')) { if (current) blocks.push(current.join('\n').trim()); current = [line]; }
    else if (current) current.push(line);
  }
  if (current) blocks.push(current.join('\n').trim());
  return blocks.filter(Boolean);
}
function snapshotConfig(extra = {}) {
  return {
    privateWorkspace: WORKSPACE, contextBudgetRatio: 0, contextBudgetHardRatio: 0, maxBytes: 0, scopeMaxBytes: 0, scopeMaxTokens: 0,
    globalMaxBytes: 0, indexMaxBytes: 0, indexMaxTokens: 0, coreMaxBytes: 0, coreMaxItems: 10, coreItemMaxBytes: 600,
    coreEnabled: true, injectIndex: true, coreOverlapThreshold: 0.6, ...extra,
  };
}
async function buildVariant(label, limit, rawArchiveMaxBytes) {
  const dir = path.join(OUT, label);
  await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  await fs.promises.mkdir(path.join(dir, 'archive'), { recursive: true });
  const activeRaw = await fs.promises.readFile(path.join(V2, 'raw_memories.md'), 'utf8');
  const archiveRaw = await fs.promises.readFile(path.join(V2, 'archive', 'raw_memories.md'), 'utf8');
  const blocks = [...blocksOf(activeRaw), ...blocksOf(archiveRaw)];
  await fs.promises.writeFile(path.join(dir, 'raw_memories.md'), `${RAW_HEADER}\n\n${blocks.join('\n\n')}\n`);
  await fs.promises.writeFile(path.join(dir, 'archive', 'raw_memories.md'), `${RAW_HEADER}\n`);
  for (const name of ['state.json', 'memory_summary.md', 'floating_core.md', 'memoir.md']) {
    const src = path.join(V2, name);
    if (fs.existsSync(src)) await fs.promises.copyFile(src, path.join(dir, name));
  }
  for (const folder of ['summary_history', 'memoir_history']) {
    const src = path.join(V2, folder);
    if (fs.existsSync(src)) await fs.promises.cp(src, path.join(dir, folder), { recursive: true });
  }
  const store = new MemoryStore({ memoryDir: dir, maxActiveMemories: limit, rawArchiveMaxBytes, maxContentBytes: 36000, now: () => new Date() });
  await store.init();
  if (typeof store._enforceLimits === 'function') await store._enforceLimits();
  const active = await store.listActive();
  const archived = await store.listArchived();
  return { label, limit, rawArchiveMaxBytes, dir, store, active, archived };
}

async function measure(variant, queries) {
  const summary = await variant.store.readSummary();
  const core = new FloatingCore({ memoryDir: variant.dir, maxItems: 10 });
  await core.init();
  const coreItems = core.list();
  const config = snapshotConfig();
  let snapshot = null;
  const snapTimes = [];
  for (let i = 0; i < 12; i += 1) {
    const start = performance.now();
    snapshot = buildSnapshot({ workspaceSummary: summary, entries: variant.active, coreItems, contextWindow: 1048576, config });
    snapTimes.push(performance.now() - start);
  }
  const activeIds = new Set(variant.active.map((entry) => entry.id));
  const all = [...variant.active, ...variant.archived];
  const expectedIds = [...new Set(queries.flatMap((query) => query.expectedFactIds))];
  const expectedActive = expectedIds.filter((id) => activeIds.has(id)).length;
  const evaluable = queries.filter((query) => query.scenario !== 'no_relevant');
  const results = [];
  const latencies = [];
  for (const query of evaluable) {
    let activeHits = [];
    const t0 = performance.now();
    activeHits = searchMemories(variant.active, { query: query.query, limit: 5 });
    latencies.push(performance.now() - t0);
    const allHits = searchMemories(all, { query: query.query, limit: 5 });
    const activeIdsHit = new Set(activeHits.map((hit) => hit.id));
    const allIdsHit = new Set(allHits.map((hit) => hit.id));
    results.push({
      id: query.id, scenario: query.scenario, expected: query.expectedFactIds,
      activeAny: query.expectedFactIds.some((id) => activeIdsHit.has(id)),
      activeAll: query.expectedFactIds.every((id) => activeIdsHit.has(id)),
      allAny: query.expectedFactIds.some((id) => allIdsHit.has(id)),
      allAll: query.expectedFactIds.every((id) => allIdsHit.has(id)),
    });
  }
  const noRelevant = queries.filter((query) => query.scenario === 'no_relevant').map((query) => {
    const hits = searchMemories(all, { query: query.query, limit: 5 });
    return { id: query.id, hits: hits.length, topScore: hits[0]?.score ?? 0 };
  });
  const mean = (values) => values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length * 100) / 100 : 0;
  return {
    label: variant.label, limit: variant.limit, rawArchiveMaxBytes: variant.rawArchiveMaxBytes,
    active: variant.active.length, archived: variant.archived.length,
    snapshotTokens: snapshot.totalTokens, snapshotBytes: snapshot.totalBytes, snapshotCoreShown: snapshot.core.shown,
    snapshotCoreTotal: snapshot.core.total, snapshotIndexCount: snapshot.index?.shown ?? null,
    expectedActiveCoverage: expectedIds.length ? Math.round(expectedActive / expectedIds.length * 1000) / 10 : 100,
    activeAnyRate: Math.round(results.filter((item) => item.activeAny).length / Math.max(1, results.length) * 1000) / 10,
    activeAllRate: Math.round(results.filter((item) => item.activeAll).length / Math.max(1, results.length) * 1000) / 10,
    allAnyRate: Math.round(results.filter((item) => item.allAny).length / Math.max(1, results.length) * 1000) / 10,
    allAllRate: Math.round(results.filter((item) => item.allAll).length / Math.max(1, results.length) * 1000) / 10,
    snapshotAvgMs: mean(snapTimes), searchAvgMs: mean(latencies),
    noRelevant: noRelevant, noRelevantWithHits: noRelevant.filter((item) => item.hits > 0).length,
  };
}

const testSet = JSON.parse(fs.readFileSync(TEST_SET, 'utf8')).items;
const variants = [];
for (const [label, limit, bytes] of [['active-500', 500, 900000], ['active-1000', 1000, 1800000], ['active-2200', 2200, 4000000]]) {
  const variant = await buildVariant(label, limit, bytes);
  variants.push(variant);
  console.log(JSON.stringify({ label, active: variant.active.length, archived: variant.archived.length }));
}
const results = [];
for (const variant of variants) results.push(await measure(variant, testSet));

// 浮动核心 15 条效果：复制 500 活跃变体，写入 15 条候选核心，对比 10/15 条快照注入。
const extra = JSON.parse(fs.readFileSync(CORE15_FILE, 'utf8'));
const core15Dir = path.join(OUT, 'core-15');
await fs.promises.rm(core15Dir, { recursive: true, force: true }).catch(() => {});
await fs.promises.cp(variants[0].dir, core15Dir, { recursive: true });
const core15Store = new MemoryStore({ memoryDir: core15Dir, maxActiveMemories: 500, rawArchiveMaxBytes: 900000, now: () => new Date() });
await core15Store.init();
const core15Active = await core15Store.listActive();
const core15Archived = await core15Store.listArchived();
const core15StoreObj = new FloatingCore({ memoryDir: core15Dir, maxItems: 15, itemMaxBytes: 600, minSources: 2 });
await core15StoreObj.init();
const core15Items = extra.slice(0, 15).map((item) => ({
  id: item.id, title: item.title, body: item.body, sources: item.sources, pinned: false,
}));
let core15Write = 'ok';
try {
  await core15StoreObj.replace(core15Items, { actor: 'capacity-test', reason: 'core15', activeIds: core15Active.map((e) => e.id), archivedIds: core15Archived.map((e) => e.id), deletedIds: [], longTermText: await core15Store.readSummary() });
} catch (error) { core15Write = String(error?.message ?? error); }
const core10Baseline = new FloatingCore({ memoryDir: V2, maxItems: 10 });
await core10Baseline.init();
const snapshotCore10 = buildSnapshot({ workspaceSummary: await core15Store.readSummary(), entries: core15Active, coreItems: core10Baseline.list(), contextWindow: 1048576, config: snapshotConfig({ coreMaxItems: 10 }) });
const core15List = core15StoreObj.list();
const snapshotCore15 = buildSnapshot({ workspaceSummary: await core15Store.readSummary(), entries: core15Active, coreItems: core15List, contextWindow: 1048576, config: snapshotConfig({ coreMaxItems: 15 }) });
const core15Result = {
  core15Write, core15Stored: core15List.length, core10Shown: snapshotCore10.core.shown, core15Shown: snapshotCore15.core.shown,
  snapshotTokens10: snapshotCore10.totalTokens, snapshotTokens15: snapshotCore15.totalTokens,
  deltaTokens: snapshotCore15.totalTokens - snapshotCore10.totalTokens,
  coreBytes10: snapshotCore10.core.bytes, coreBytes15: snapshotCore15.core.bytes,
};
const summary = { generatedAt: new Date().toISOString(), base: V2, testSetTotal: testSet.length, capacities: results, core15: core15Result };
await fs.promises.writeFile(path.join(OUT, 'capacity-summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
