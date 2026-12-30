/**
 * 子代理 B 补充测试 · C Deep 周期整合缺口
 *
 * 既有 test/deep-consolidation-batch.test.js 已覆盖：0/14/15/16/30/31；封顶归档；口径排除；同毫秒一次同步；
 * 重启续跑；link 部分提交；截断/解析失败每批 ≤2 请求、延期、不阻塞、手动；每日额度（同日）；输入规模与候选；
 * 替代冲突（已被他人替代）；向量候选与降级；纯函数边界。
 * 本文件补：
 *   C-1 并发：runConsolidation 单飞；批次处理期间新增的记忆进入下一批（不丢、不重、不混入当前批）；
 *   C-2 超时路径：底层调用抛错（LLM_TIMEOUT）→ 每批 2 次请求后延期、不阻塞后续批次；
 *   C-3 真实 CuratorService 作为调用层：singleAttempt/maxRequests=1 生效，一批失败时 llm.generate 恰好 2 次；
 *   C-4 本批条目处理前被删除 / 记录缺失：跳过计数、输入只含存活条目、批次正常完成；整批被删 → noop；
 *   C-5 每日额度跨天重置（可变时钟）；
 *   C-6 supersede 反向 / 循环 / 自引用冲突只记录不执行；
 *   C-7 /state 接口与 deep.status() 暴露 2.4.2 新字段（游标、队列、延期、批次额度、配置键）；
 *   C-8 插件层 memory_deep action=consolidate 手动处理一个批次。
 * 运行：node --test test/subagent-b-deep.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService } from '../lib/deepmem.js';
import { CuratorService } from '../lib/curator.js';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { callTool, fakeAgent, hitRoute, setupPlugin, sleep } from './v2-helpers.js';
import { makeTempDir, fixedNow } from './helpers.js';

const DAY1 = new Date('2026-12-30T12:00:00+08:00');
const NOW = () => new Date(DAY1);

function makeCurator(options = {}) {
  const calls = [];
  const curator = {
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text: String(text), maxTokens, purpose, controls });
      if (options.gate) await options.gate(calls.length);
      if (options.error) throw options.error;
      if (options.stream) return options.stream(calls.length);
      return { text: JSON.stringify(typeof options.plan === 'function' ? options.plan(calls.length, String(text)) : (options.plan ?? { noChanges: true })), finishKind: options.finishKind ?? 'completed', requests: 1 };
    },
  };
  return { curator, calls };
}

async function setup(t, { curator, config = {}, now = NOW, batchSize = undefined } = {}) {
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({ memoryDir: dir, now, idFactory: () => `mem-${String(++seq).padStart(8, '0')}`, maxActiveMemories: 500, rawArchiveMaxBytes: 900000 });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now });
  await memoir.init();
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationRunsPerDay: 100, ...(batchSize ? { deepConsolidationBatchSize: batchSize } : {}), ...config }, logger: { warn: () => {} }, now });
  await deep.init();
  return { dir, store, memoir, deep };
}

async function addMany(store, count, prefix = '新增') {
  const out = [];
  for (let index = 0; index < count; index += 1) {
    out.push(await store.add({ content: `${prefix}记忆 ${index}：用户在合成测试里说了第 ${index} 件事。`, summary: `${prefix} ${index}`, tags: ['合成'], category: 'daily.event' }));
  }
  return out;
}

async function stateOf(store) {
  return JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
}

const idsIn = (text) => [...new Set([...String(text).matchAll(/mem-[0-9a-f]{8}/g)].map((match) => match[0]))];
/** 模型输入分两段：本批新增记忆 + 相关旧记忆候选。这里只取本批段，供“当前批输入只含本批条目”断言。 */
const batchOnly = (text) => {
  const value = String(text);
  const cut = value.indexOf('## 相关旧记忆候选');
  return cut >= 0 ? value.slice(0, cut) : value;
};

test('C-1 并发：第二个 runConsolidation 被单飞拒绝；批次处理期间新增的记忆进入下一批，不丢失、不重复、不混入当前批', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let markEntered;
  const entered = new Promise((resolve) => { markEntered = resolve; });
  let gated = false;
  const made = makeCurator({ gate: async () => { if (!gated) { gated = true; markEntered(); await gate; } } });
  const { deep, store } = await setup(t, { curator: made.curator, batchSize: 2 });
  const first = await addMany(store, 2, '第一批');
  assert.equal((await deep.dueConsolidation()).pending, 2);

  const running = deep.runConsolidation('manual');
  // 确定性等待：模型调用真正进入等待阶段，不依赖磁盘/调度速度的固定 sleep。
  let gateTimer;
  await Promise.race([
    entered,
    new Promise((_, reject) => { gateTimer = setTimeout(() => reject(new Error('等待模型调用进入阶段超时')), 2000); }),
  ]);
  clearTimeout(gateTimer);
  // 注：runConsolidation 是 async 函数，返回的是包了一层的 Promise（与原 _running 不是同一对象）；
  // 这里断言“批次在途”这一事实，而不是 Promise 身份。
  assert.equal(typeof deep._running?.then, 'function', '批次在途');
  const second = await deep.runConsolidation('manual');
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'already-running');
  assert.equal(made.calls.length, 1, '并发调用不产生第二次模型请求');

  // 批次处理期间新增 2 条（journal 已追加，但队列同步尚未发生）
  const later = await addMany(store, 2, '第二批');
  release();
  const r1 = await running;
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.run.ids, first.map((entry) => entry.id));
  assert.deepEqual(idsIn(batchOnly(made.calls[0].text)), first.map((entry) => entry.id), '当前批输入只含本批条目');

  const due = await deep.dueConsolidation();
  assert.equal(due.pending, 2, '处理期间新增的 2 条进入下一批');
  const state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, later.map((entry) => entry.id));
  const r2 = await deep.runConsolidation('manual');
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.run.ids, later.map((entry) => entry.id));
  assert.deepEqual(idsIn(batchOnly(made.calls[1].text)), later.map((entry) => entry.id), '第二批的本批段只含第二批条目（候选段可含相关旧条目）');
  assert.equal((await deep.dueConsolidation()).pending, 0);
  assert.equal(made.calls.length, 2);
});

test('C-2 超时：同一批累计 2 次请求后延期；不轮转、不阻塞后续批次', async (t) => {
  const made = makeCurator({ error: Object.assign(new Error('请求超时'), { code: 'LLM_TIMEOUT' }) });
  const { deep, store } = await setup(t, { curator: made.curator, batchSize: 2 });
  const a = await addMany(store, 2, '批次A');
  const b = await addMany(store, 2, '批次B');
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LLM_TIMEOUT');
  assert.equal(result.requests, 2, '超时也只重试一次');
  assert.equal(result.attempts, 2);
  assert.equal(made.calls.length, 2);
  const state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, b.map((entry) => entry.id), '失败批次移出未认领队列，后续批次保持原顺序');
  assert.equal(state.consolidation.batches.length, 1);
  assert.deepEqual(state.consolidation.batches[0].ids, a.map((entry) => entry.id));
  assert.equal(state.consolidation.batches[0].deferred, true, '手动批次失败后进入延期');
  assert.equal(state.consolidation.batches[0].autoRequests, 0, '手动请求不计入自动预算');
  assert.equal(state.consolidation.batches[0].manualRequests, 2);
  assert.equal(state.consolidation.failure.code, 'LLM_TIMEOUT');
  assert.equal((await deep.dueConsolidation()).due, true, '到期判定只针对未认领队列，不被延期批次挡住');
  assert.equal(state.consolidation.lastBatch.failed, true);
  assert.equal(state.consolidation.lastBatch.requests, 2);
});

test('C-3 真实 CuratorService 调用层：singleAttempt/maxRequests=1 传到底层；供应商持续报错时一批恰好 2 次 llm.generate', async (t) => {
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({ memoryDir: dir, now: NOW, idFactory: () => `mem-${String(++seq).padStart(8, '0')}` });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  let generateCalls = 0;
  const llm = { async generate() { generateCalls += 1; throw new Error('模拟供应商 500'); } };
  const curator = new CuratorService({
    store,
    sessionQuery: { async listSessions() { return []; }, async readSession() { throw new Error('no sessions'); } },
    llm,
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    privateWorkspace: 'C:\\memory-workspace',
    config: { curatorEnabled: true, longTermMode: 'apply', autoSummary: true, curatorTimeoutMs: 5000 },
  });
  await curator.init();
  const controls = [];
  const original = curator.callLlm.bind(curator);
  curator.callLlm = (system, text, maxTokens, purpose, inner) => { controls.push({ purpose, inner }); return original(system, text, maxTokens, purpose, inner); };
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100, deepTimeoutMs: 5000 }, logger: { warn: () => {} }, now: NOW });
  await deep.init();
  await addMany(store, 2);
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LLM_PROVIDER_ERROR', 'Curator 把供应商错误以稳定错误码抛给 Deep');
  assert.equal(result.requests, 2);
  assert.equal(generateCalls, 2, '一批最多 2 次真实请求（底层不再放大重试阶梯）');
  assert.equal(controls.length, 2);
  for (const item of controls) {
    assert.equal(item.purpose, 'memory-deep-consolidate');
    assert.equal(item.inner.singleAttempt, true, '单次尝试：不走 default/longer-retry/longer-no-effort 三段阶梯');
    assert.equal(item.inner.maxRequests, 1, '每次 callLlm 最多 1 次真实请求');
    assert.equal(item.inner.timeoutMs, 5000);
  }
  const state = await stateOf(store);
  assert.equal(state.consolidation.queue.length, 0, '失败批次已认领，不留在未认领队列');
  assert.equal(state.consolidation.batches.length, 1, '失败批次保留');
  assert.equal(state.consolidation.batches[0].ids.length, 2);
  assert.equal(state.consolidation.batches[0].deferred, true);
  assert.equal(state.consolidation.batches[0].manualRequests, 2);
  assert.equal(state.consolidation.failure.code, 'LLM_PROVIDER_ERROR');
});

test('C-4 本批条目处理前被删除 / 记录缺失：跳过计数准确、输入只含存活条目、批次正常完成并清出队列；整批被删 → noop 且不发请求', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store } = await setup(t, { curator: made.curator, batchSize: 3 });
  const [x, y, z] = await addMany(store, 3);
  await store.forget(y.id, '处理前删除');
  // 先让队列同步一次（x、y、z 都入队），再把队列改成“含一条已不存在记录的 ID”（模拟文件被外部修复移除）
  assert.equal((await deep.dueConsolidation()).pending, 3);
  deep.state.consolidation.queue = [x.id, y.id, 'mem-ffffffff'];
  await deep._writeState({ consolidation: deep.state.consolidation });
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, true);
  assert.equal(result.run.size, 3, '批次大小按入队 ID 计');
  assert.equal(result.run.skipped, 2, '一条已删除 + 一条缺失 → 跳过 2');
  assert.equal(result.run.requests, 1);
  assert.deepEqual(idsIn(batchOnly(made.calls[0].text)), [x.id], '只有存活条目进入本批输入段（候选段可含其他相关句子）');
  assert.equal((await stateOf(store)).consolidation.queue.length, 0);
  assert.ok(z.id);

  // 整批都被删除 → noop：不请求模型、批次清出、记录 skipped
  const [p, q] = await addMany(store, 2, '整批删除');
  await store.forget(p.id, '处理前删除');
  await store.forget(q.id, '处理前删除');
  const noop = await deep.runConsolidation('manual');
  assert.equal(noop.ok, true);
  assert.equal(noop.noop, true);
  assert.equal(noop.run.skipped, 2);
  assert.equal(noop.run.requests, 0);
  assert.equal(made.calls.length, 1, 'noop 不发请求');
  assert.equal((await deep.dueConsolidation()).pending, 0);
  const journal = await readFile(path.join(store.memoryDir, 'journal.jsonl'), 'utf8');
  assert.ok(journal.includes('"kind":"batch"'), 'noop 批次也写 journal 记录（含 skipped 数）');
});

test('C-5 每日额度跨天重置：当日额度用尽后顺延；时钟进入下一天后自动到期且计数从 0 重新开始', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  let current = DAY1;
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationRunsPerDay: 2 }, batchSize: 2, now: () => new Date(current) });
  await addMany(store, 6);
  assert.equal((await deep.runConsolidation('batch')).ok, true);
  assert.equal((await deep.runConsolidation('batch')).ok, true);
  const limited = await deep.dueConsolidation();
  assert.equal(limited.due, false);
  assert.equal(limited.reason, 'daily-limit');
  assert.equal(limited.batchesToday, 2);
  assert.equal(limited.pending, 2, '超出额度的批次顺延，不丢失');

  // 同一天内再次检查：仍受限
  current = new Date(DAY1.getTime() + 3 * 60 * 60_000);
  assert.equal((await deep.dueConsolidation()).reason, 'daily-limit');

  // 跨天（按服务 now() 的 ISO 日期）：额度重置，自动到期，计数重新从 1 开始
  current = new Date(DAY1.getTime() + 24 * 60 * 60_000);
  const nextDay = await deep.dueConsolidation();
  assert.equal(nextDay.due, true);
  assert.equal(nextDay.batchesToday, 0, '跨天后今日批次计数归零');
  const run = await deep.runConsolidation('batch');
  assert.equal(run.ok, true);
  const state = await stateOf(store);
  assert.equal(state.consolidation.batchesToday.day, current.toISOString().slice(0, 10));
  assert.equal(state.consolidation.batchesToday.count, 1);
  assert.equal((await deep.dueConsolidation()).pending, 0);
});

test('C-6 supersede 反向 / 循环 / 自引用：只记录冲突，不改写任何条目的有效性', async (t) => {
  let plan = null;
  const made = makeCurator({ plan: () => plan });
  const { deep, store } = await setup(t, { curator: made.curator, batchSize: 2 });
  const [a, b] = await addMany(store, 2);
  plan = { noChanges: false, duplicates: [], corrections: [{ oldId: a.id, newId: b.id, reason: '明确更正', explicit: true }], associations: [] };
  let result = await deep.runConsolidation('manual');
  assert.equal(result.run.superseded, 1);
  assert.equal((await store.get(a.id)).validity, 'historical');
  assert.equal((await store.get(b.id)).supersedes, a.id);

  // 反向：B 已替代 A，再要求 A 替代 B → 冲突只记录（本批 [c,d] 提供新条目）
  const [c, d] = await addMany(store, 2, '后续');
  plan = { noChanges: false, duplicates: [], corrections: [
    { oldId: b.id, newId: a.id, reason: '反向替代', explicit: true },
    { oldId: c.id, newId: c.id, reason: '自引用', explicit: true },
  ], associations: [{ from: d.id, to: d.id, reason: '自关联' }] };
  result = await deep.runConsolidation('manual');
  assert.equal(result.run.superseded, 0);
  assert.ok(result.run.errors.some((item) => /替代跳过/.test(item)), '反向/来源不合法替代被记录');
  assert.equal((await store.get(b.id)).validity, 'current', 'B 仍是当前事实');
  assert.equal((await store.get(b.id)).supersededBy ?? '', '');
  assert.equal((await store.get(a.id)).supersededBy, b.id, 'A 的替代指向不被改判');
  assert.equal((await store.get(c.id)).validity, 'current', '自引用被忽略');

  // 新一批 [e,f]：E→F 明确更正应生效
  const [e, f] = await addMany(store, 2, '再后');
  plan = { noChanges: false, duplicates: [], corrections: [{ oldId: e.id, newId: f.id, reason: '明确更正', explicit: true }], associations: [] };
  result = await deep.runConsolidation('manual');
  assert.equal(result.run.superseded, 1);
  assert.equal((await store.get(e.id)).supersededBy, f.id);

  // 循环：同一批里同时要求 G→H 与 H→G。第一条生效后 G 已是历史，第二条被“新条目已是历史”拦截，不得形成互替
  const [g, h] = await addMany(store, 2, '循环');
  plan = { noChanges: false, duplicates: [], corrections: [
    { oldId: g.id, newId: h.id, reason: '要求 G 被 H 替代', explicit: true },
    { oldId: h.id, newId: g.id, reason: '要求 H 被 G 替代', explicit: true },
  ], associations: [] };
  const cycleRun = await deep.runConsolidation('manual');
  assert.equal(cycleRun.run.superseded, 1, '只有第一条生效');
  const gEntry = await store.get(g.id);
  const hEntry = await store.get(h.id);
  const cyc = (gEntry.supersededBy === h.id && hEntry.supersededBy === g.id);
  assert.equal(cyc, false, '循环替代不得成立');
  assert.equal(hEntry.supersedes, g.id);
  // 已替代过别的条目的条目不能再作为替代者（supersedes 为单值，不得覆盖）：
  // 在当前批中构造一个已有 supersedes 的新条目，再要求它替代另一条 current 记忆。
  const [k, l] = await addMany(store, 2, '覆盖');
  await store.update(k.id, { supersedes: g.id }, 'test-prepare-existing-supersedes');
  plan = { noChanges: false, duplicates: [], corrections: [{ oldId: c.id, newId: k.id, reason: '覆盖替代指向', explicit: true }], associations: [] };
  const guardRun = await deep.runConsolidation('manual');
  assert.equal(guardRun.run.superseded, 0, '替代者已替代过其他条目时只记录冲突');
  assert.equal((await store.get(c.id)).validity, 'current', '原条目不被改判');
  assert.equal((await store.get(k.id)).supersedes, g.id, '新条目的替代指向不被覆盖');
  assert.ok(l.id);
});

test('C-7 deep.status() 与 /state 接口暴露 2.4.2 新字段：游标基线、队列、延期、批次额度、配置键（旧键兼容保留）', async (t) => {
  const made = makeLlmForPlugin();
  const plugin = await setupPlugin(t, {
    context: { llm: made.llm, defaultModel: { provider: 'deepseek-account', model: 'deepseek-flash' } },
    config: { curatorEnabled: true, longTermMode: 'apply', autoSummary: true },
  });
  const { workspace, tools, routes } = plugin;
  const agent = fakeAgent({ cwd: workspace, id: 'session-state' }).agent;
  await callTool(tools, 'memory_add', { content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] }, agent);
  const { status, body } = await hitRoute(routes, 'state', {});
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  // 游标基线：首次启用以 journal 末尾为基线，不回放历史
  const consolidation = body.deep.consolidation;
  assert.ok(consolidation, 'deep.consolidation 可见');
  assert.equal(consolidation.baselineReason, 'batch-cursor');
  assert.ok(consolidation.baselineAt);
  assert.ok(consolidation.addCursor && Array.isArray(consolidation.addCursor.ids), '新增游标可见');
  assert.ok(Array.isArray(consolidation.queue));
  assert.equal(consolidation.queue.length, 1, '新增 1 条后队列长度为 1');
  assert.ok(Array.isArray(consolidation.deferred));
  assert.equal(consolidation.deferred.length, 0);
  assert.deepEqual(consolidation.batchesToday, { day: new Date().toISOString().slice(0, 10), count: 0 });
  assert.equal(body.deep.consolidationEnabled, true);
  // 配置键：新键在 effectiveConfig 中可见，旧键兼容保留
  assert.equal(body.effectiveConfig.deepConsolidationBatchSize, DEFAULT_CONFIG.deepConsolidationBatchSize);
  assert.equal(body.effectiveConfig.deepConsolidationCandidateMax, DEFAULT_CONFIG.deepConsolidationCandidateMax);
  assert.equal(body.effectiveConfig.deepConsolidationInputMaxBytes, DEFAULT_CONFIG.deepConsolidationInputMaxBytes);
  assert.equal(body.effectiveConfig.deepConsolidationRunsPerDay, DEFAULT_CONFIG.deepConsolidationRunsPerDay);
  assert.equal(DEFAULT_CONFIG.deepConsolidationBatchSize, 15);
  assert.ok('deepConsolidationMinEntries' in body.effectiveConfig, '旧键保留以兼容旧配置');
  assert.ok('deepConsolidationIntervalHours' in body.effectiveConfig);
  // Curator 状态字段
  assert.equal(body.curator.longTermAutoTrigger, 'new-root-session');
  assert.equal(typeof body.curator.pendingNominations, 'number');
  assert.equal(typeof body.curator.autoSynthInFlight, 'boolean');
  assert.equal(body.curator.longTermMode, 'apply');
});

function makeLlmForPlugin() {
  const calls = { deep: 0, longTerm: 0 };
  const llm = {
    async generate({ system, text, messages }) {
      if (String(system).includes('短期记忆维护器')) { calls.deep += 1; return '{"noChanges":true,"duplicates":[],"corrections":[],"associations":[]}'; }
      if (String(system).includes('长期记忆策展人')) { calls.longTerm += 1; return '# 示例长期记忆\n\n- 用户偏好慢节奏钢琴曲。'; }
      return '{"operations":[],"needsConfirmation":[]}';
    },
  };
  return { llm, calls };
}

test('C-8 插件层：memory_deep action=consolidate 手动处理一个批次（不受自动阈值/额度限制），完成后队列清空', async (t) => {
  const made = makeLlmForPlugin();
  const plugin = await setupPlugin(t, {
    context: { llm: made.llm, defaultModel: { provider: 'deepseek-account', model: 'deepseek-flash' } },
    config: { curatorEnabled: true, longTermMode: 'apply', autoSummary: true, deepConsolidationBatchSize: 3 },
  });
  const { workspace, tools } = plugin;
  const agent = fakeAgent({ cwd: workspace, id: 'session-deep' }).agent;
  for (let index = 0; index < 4; index += 1) {
    await callTool(tools, 'memory_add', { content: `手动新增 ${index}：用户说了第 ${index} 件事。`, summary: `手动新增 ${index}`, tags: ['手动'] }, agent);
  }
  const status = await callTool(tools, 'memory_deep', { action: 'status' }, agent);
  assert.match(String(status), /周期整合\(2\.4\.2\): 待处理新增 4 条/);
  assert.match(String(status), /批次大小 3/);

  const result = await callTool(tools, 'memory_deep', { action: 'consolidate' }, agent);
  assert.match(String(result), /深度整合批次完成：3 条新增/);
  assert.match(String(result), /请求 1 次/);
  assert.equal(made.calls.deep, 1);
  const after = await callTool(tools, 'memory_deep', { action: 'status' }, agent);
  assert.match(String(after), /待处理新增 1 条/);
  const again = await callTool(tools, 'memory_deep', { action: 'consolidate' }, agent);
  assert.match(String(again), /深度整合批次完成：1 条新增/, '手动入口可处理不足 batchSize 的尾批');
  assert.equal(made.calls.deep, 2);
  const empty = await callTool(tools, 'memory_deep', { action: 'consolidate' }, agent);
  assert.match(String(empty), /未运行：nothing-pending/);
  assert.equal(made.calls.deep, 2);
});
