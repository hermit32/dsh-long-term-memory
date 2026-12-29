#!/usr/bin/env node
/** 2C4.1：多路径检索评估（关键词、语义、实际 memory_lookup 工具、真实 pre-step 自动注入）。 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MemoryStore } from '../lib/store.js';
import { searchMemories } from '../lib/search.js';
import { VectorIndex } from '../lib/embedding/index-store.js';
import { EmbeddingClient } from '../lib/embedding/client.js';
import { apply } from '../lib/index.js';
import { DEFAULT_CONFIG } from '../lib/config.js';

const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const V2 = process.argv[2] || path.join(WORKSPACE, '.dsh', 'memories-feiyu');
const TEST_SET = process.argv[3] || path.join(WORKSPACE, 'retrieval-testset-v2.json');
const OUT = process.argv[4] || path.join(WORKSPACE, 'retrieval-evaluation-v2.json');
const WORK = path.join(path.dirname(OUT), 'retrieval-eval-work');
await fs.promises.rm(WORK, { recursive: true, force: true }).catch(() => {});
await fs.promises.mkdir(path.join(WORK, 'workspace'), { recursive: true });
const memoryCopy = path.join(WORK, 'memory');
await fs.promises.cp(V2, memoryCopy, { recursive: true });

const testSet = JSON.parse(fs.readFileSync(TEST_SET, 'utf8')).items;
const store = new MemoryStore({ memoryDir: memoryCopy, now: () => new Date() });
await store.init();
const active = await store.listActive();
const archived = await store.listArchived();
const allEntries = [...active, ...archived];

function fakeContext(handlers) {
  const tools = new Map();
  const agents = new Map();
  const registry = { list: () => [...agents.values()], roots: () => [...agents.values()], get: (id) => agents.get(id) };
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { return factory(); },
    get(name) {
      if (name === 'agents') return registry;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) };
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (factory) => factory(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register() { return () => {}; } }, effect: (factory) => factory() });
    },
  };
  return { ctx, tools, agents };
}

const handlers = new Map();
const { ctx, tools, agents } = fakeContext(handlers);
await apply(ctx, {
  privateWorkspace: path.join(WORK, 'workspace'),
  memoryDir: memoryCopy,
  globalMemoryDir: path.join(WORK, 'global'),
  curatorEnabled: false, dreamingEnabled: false, deepEnabled: false, retrievalEnabled: true,
  assistedEnabled: false, embeddingEnabled: false, retrievalMaxTokens: 6000, retrievalMaxBytes: 24000,
  retrievalInjectMax: 12, retrievalCandidatesMax: 30,
});
const userMessage = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
function makeAgent(index) {
  const id = `eval-session-${String(index).padStart(4, '0')}`;
  const agent = {
    session: { id, header: { id, cwd: path.join(WORK, 'workspace') }, snapshotEvents: () => [], deriveMessages: () => [] },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    inbox: { nextStep: [], replace: () => false, remove: () => {} }, inject: () => {},
  };
  agents.set(id, agent);
  return agent;
}

// 关键词
const keywordRows = [];
for (const query of testSet) {
  const hits = searchMemories(allEntries, { query: query.query, limit: 5 });
  keywordRows.push({ id: query.id, scenario: query.scenario, expected: query.expectedFactIds, hitIds: hits.map((hit) => hit.id), topScore: hits[0]?.score ?? 0 });
}

// 真实 memory_lookup 工具
const toolRows = [];
const tool = tools.get('memory_lookup');
for (let index = 0; index < testSet.length; index += 1) {
  const query = testSet[index];
  const agent = makeAgent(index);
  let text = '';
  let error = '';
  try {
    text = String(await tool.execute({ query: query.query, limit: 12, scope: 'all' }, { agent }));
  } catch (err) { error = String(err?.message ?? err); }
  toolRows.push({ id: query.id, scenario: query.scenario, expected: query.expectedFactIds, text, error });
  if (index === 0) console.log(JSON.stringify({ toolLoaded: Boolean(tool), firstToolError: error, firstToolChars: text.length }));
}

// 真实 pre-step 自动注入
const preStep = handlers.get('agent/pre-step');
const autoRows = [];
for (let index = 0; index < testSet.length; index += 1) {
  const query = testSet[index];
  const agent = makeAgent(index);
  let text = '';
  let error = '';
  try {
    const input = [userMessage(query.query)];
    const result = await preStep({ agent, messages: input }, async () => ({ messages: input }));
    const recallMessages = (result?.messages ?? []).filter((message) => message?.source?.kind === 'feiyu-memory-recall');
    text = recallMessages.map((message) => (Array.isArray(message.content) ? message.content.map((part) => part?.text ?? '').join('') : String(message?.content ?? ''))).join('\n');
  } catch (err) { error = String(err?.message ?? err); }
  autoRows.push({ id: query.id, scenario: query.scenario, expected: query.expectedFactIds, text, error });
  if (index === 0) console.log(JSON.stringify({ preStepLoaded: Boolean(preStep), firstAutoError: error, firstAutoChars: text.length }));
}

// 语义：本地 bge-m3 索引
let semanticRows = [];
let semanticError = '';
try {
  const index = new VectorIndex({ dir: path.join(memoryCopy, 'vectors'), dim: 1024, modelTag: 'bge-m3-onnx-int8', modelVersion: 'v1' });
  const loaded = await index.load();
  if (!loaded?.ok) throw new Error(`index load: ${loaded?.reason ?? 'unknown'}`);
  const client = new EmbeddingClient({
    embeddingEnabled: true, embeddingThreads: 4, embeddingIdleSeconds: 900, embeddingColdTimeoutMs: 30000, embeddingWarmTimeoutMs: 8000,
    embeddingPython: DEFAULT_CONFIG.embeddingPython,
    embeddingWorker: DEFAULT_CONFIG.embeddingWorker,
    embeddingModelDir: DEFAULT_CONFIG.embeddingModelDir,
  });
  try {
    const queries = testSet.map((query) => query.query);
    const embedded = await client.embedBatch(queries, { batchSize: 16 });
    const vectors = embedded.vectors ?? [];
    if (vectors.length !== queries.length) throw new Error(`embed length ${vectors.length}/${queries.length}`);
    for (let i = 0; i < testSet.length; i += 1) {
      const hits = index.search(vectors[i], { topK: 10, minSim: 0.3 });
      semanticRows.push({ id: testSet[i].id, scenario: testSet[i].scenario, expected: testSet[i].expectedFactIds, hitIds: hits.map((hit) => hit.id), topScore: hits[0]?.sim ?? 0 });
    }
  } finally { try { await client.shutdown?.(); } catch { /* ignore */ } }
} catch (error) {
  semanticError = String(error?.message ?? error);
  semanticRows = testSet.map((query) => ({ id: query.id, scenario: query.scenario, expected: query.expectedFactIds, hitIds: [], topScore: 0 }));
}

function stats(rows) {
  const evaluable = rows.filter((row) => row.scenario !== 'no_relevant');
  const noRelevant = rows.filter((row) => row.scenario === 'no_relevant');
  const hasExpected = (row) => row.expected.length > 0 && (row.hitIds ? row.expected.some((id) => row.hitIds.includes(id)) : false);
  const allExpected = (row) => row.expected.length > 0 && (row.hitIds ? row.expected.every((id) => row.hitIds.includes(id)) : false);
  return {
    total: rows.length, evaluable: evaluable.length, noRelevant: noRelevant.length,
    anyRate: evaluable.length ? Math.round(evaluable.filter(hasExpected).length / evaluable.length * 1000) / 10 : 0,
    allRate: evaluable.length ? Math.round(evaluable.filter(allExpected).length / evaluable.length * 1000) / 10 : 0,
    noRelevantHit: noRelevant.filter((row) => (row.hitIds ? row.hitIds.length > 0 : Boolean(row.text))).length,
  };
}
function textStats(rows) {
  const evaluable = rows.filter((row) => row.scenario !== 'no_relevant');
  const noRelevant = rows.filter((row) => row.scenario === 'no_relevant');
  const hasExpected = (row) => row.expected.length > 0 && row.expected.some((id) => row.text.includes(id));
  const allExpected = (row) => row.expected.length > 0 && row.expected.every((id) => row.text.includes(id));
  return {
    total: rows.length, evaluable: evaluable.length, noRelevant: noRelevant.length,
    anyRate: evaluable.length ? Math.round(evaluable.filter(hasExpected).length / evaluable.length * 1000) / 10 : 0,
    allRate: evaluable.length ? Math.round(evaluable.filter(allExpected).length / evaluable.length * 1000) / 10 : 0,
    noRelevantHit: noRelevant.filter((row) => /(?:### |\b\d+\. )?(?:mem-[0-9a-f]{8}|mm-[0-9a-f]{8}|fc-[0-9a-f]{8}|summary:[0-9a-f]{8})/i.test(row.text)).length,
  };
}
const summary = {
  generatedAt: new Date().toISOString(), testSet: testSet.length,
  keyword: stats(keywordRows), semantic: semanticsSummary(semanticRows, semanticError), tool: textStats(toolRows), autoInjection: textStats(autoRows),
};
function semanticsSummary(rows, error) {
  const base = stats(rows);
  return { ...base, error };
}
function scenarioStats(rows, textMode) {
  const scenarios = [...new Set(rows.map((row) => row.scenario))];
  const result = {};
  for (const scenario of scenarios) {
    const group = rows.filter((row) => row.scenario === scenario);
    const evaluable = group.filter((row) => scenario !== 'no_relevant');
    const has = (row) => textMode ? row.expected.some((id) => row.text.includes(id)) : row.expected.some((id) => row.hitIds.includes(id));
    const every = (row) => textMode ? row.expected.every((id) => row.text.includes(id)) : row.expected.every((id) => row.hitIds.includes(id));
    result[scenario] = {
      n: group.length,
      anyRate: evaluable.length ? Math.round(evaluable.filter(has).length / evaluable.length * 1000) / 10 : null,
      allRate: evaluable.length ? Math.round(evaluable.filter(every).length / evaluable.length * 1000) / 10 : null,
      noRelevantWithHits: scenario === 'no_relevant' ? group.filter((row) => textMode ? /(?:mem-[0-9a-f]{8}|mm-[0-9a-f]{8}|fc-[0-9a-f]{8}|summary:[0-9a-f]{8})/i.test(row.text) : row.hitIds.length > 0).length : undefined,
    };
  }
  return result;
}
summary.keywordByScenario = scenarioStats(keywordRows, false);
summary.semanticByScenario = scenarioStats(semanticRows, false);
summary.toolByScenario = scenarioStats(toolRows, true);
summary.autoByScenario = scenarioStats(autoRows, true);
function idsInText(text) {
  return [...new Set(String(text ?? '').match(/(?:mem|mm|fc)-[0-9a-f]{8}|summary:[0-9a-f]{8}/gi) ?? [])];
}
const detailed = {
  summary, keyword: keywordRows, semantic: semanticRows,
  tool: toolRows.map(({ text, ...rest }) => ({ ...rest, memoryIds: idsInText(text) })),
  autoInjection: autoRows.map(({ text, ...rest }) => ({ ...rest, memoryIds: idsInText(text) })),
};
await fs.promises.writeFile(OUT, JSON.stringify(detailed, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
