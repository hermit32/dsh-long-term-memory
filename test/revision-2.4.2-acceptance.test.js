/**
 * 2.4.2 修订轮次验收：输入预算、严格输出校验、替代方向、部分写入恢复、
 * 请求预算、D6 流式 finish 协议与 D7 冷库只读。
 * 全部使用合成数据和隔离临时目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import {
  DeepMemoryService,
  buildConsolidateBatchInput,
  validateConsolidationBatchPlan,
  DEEP_CONSOLIDATE_BATCH_SYSTEM_PROMPT,
} from '../lib/deepmem.js';
import { CuratorService } from '../lib/curator.js';
import { makeTempDir } from './helpers.js';

const NOW = () => new Date('2026-12-30T12:00:00+08:00');

function makeCurator(options = {}) {
  const calls = [];
  const curator = {
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text: String(text), maxTokens, purpose, controls });
      if (options.error) throw options.error;
      if (options.respond) return options.respond(calls.length, String(text));
      return {
        text: JSON.stringify(typeof options.plan === 'function' ? options.plan(calls.length, String(text)) : (options.plan ?? { noChanges: true })),
        finishKind: options.finishKind ?? 'completed',
        requests: 1,
      };
    },
  };
  return { curator, calls };
}

async function setup(t, { curator, config = {}, retriever = null } = {}) {
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({ memoryDir: dir, now: NOW, idFactory: () => `mem-${String(++seq).padStart(8, '0')}`, maxActiveMemories: 500, rawArchiveMaxBytes: 900000 });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationRunsPerDay: 100, ...config }, logger: { warn: () => {} }, now: NOW });
  if (retriever) deep.retriever = retriever;
  await deep.init();
  return { dir, store, memoir, deep };
}

async function add(store, content, extra = {}) {
  return store.add({ content, summary: content.slice(0, 40), tags: ['合成'], category: 'daily.event', ...extra });
}

async function addMany(store, count, prefix = '新增', body = null) {
  const out = [];
  for (let index = 0; index < count; index += 1) {
    out.push(await add(store, body ?? `${prefix}记忆 ${index}：用户在合成测试里说了第 ${index} 件事。`, { summary: `${prefix} ${index}` }));
  }
  return out;
}

async function stateOf(store) {
  return JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
}

const batchOnly = (text) => String(text).split('## 相关旧记忆候选')[0];

/* ------------------------------ 输入预算 ------------------------------ */

test('输入预算：15 条长记忆全部进入；本批优先于大量历史候选；任务说明保留', () => {
  const batch = Array.from({ length: 15 }, (_, index) => ({
    id: `mem-${String(index + 1).padStart(8, '0')}`,
    content: `第${index}条本批长记忆。${'雨天慢钢琴与窗边水声。'.repeat(80)}`,
    summary: `本批长记忆 ${index}`,
    tags: ['合成'], category: 'daily.event', createdAt: '2026-12-30T10:00:00+08:00',
  }));
  const candidates = Array.from({ length: 20 }, (_, index) => ({
    id: `mem-${String(index + 101).padStart(8, '0')}`,
    content: `候选长记忆 ${index}。${'旧钢琴回忆与雨天。'.repeat(80)}`,
    summary: `候选 ${index}`,
    tags: ['旧'], category: 'historical.record', status: 'active', createdAt: '2026-11-01T10:00:00+08:00',
  }));
  const input = buildConsolidateBatchInput({ batch, candidates, maxBytes: 24000, maxTokens: 12000 });
  assert.equal(input.includedCandidateIds.length < candidates.length, true, '历史候选必须首先被裁剪');
  assert.deepEqual(input.includedBatchIds, batch.map((entry) => entry.id), '15 条本批必须全部进入输入');
  assert.match(input.text, /## 任务/);
  assert.ok(input.bytes <= 24000);
  assert.match(DEEP_CONSOLIDATE_BATCH_SYSTEM_PROMPT, /归档候选只读|C=归档/);
});

test('输入预算：中文/多字节单条超长安全截断，ID、概述和任务保留', () => {
  const entry = { id: 'mem-00000001', content: '汉'.repeat(20000), summary: '多字节摘要', tags: ['中文'], category: 'daily.event' };
  for (const maxBytes of [3000, 6000, 12000]) {
    const input = buildConsolidateBatchInput({ batch: [entry], candidates: [], maxBytes, maxTokens: 12000 });
    assert.deepEqual(input.includedBatchIds, [entry.id]);
    assert.ok(input.bytes <= maxBytes);
    assert.match(input.text, /## 任务/);
    assert.match(input.text, /多字节摘要/);
    assert.equal(input.text.includes('\uFFFD'), false, 'UTF-8 截断不得产生替换字符');
  }
});

test('输入预算：低预算剩余记录保留，仍在原批次内后续自动处理，无需重新凑满 15 条', async (t) => {
  let modelCalls = 0;
  const made = makeCurator({ respond: () => { modelCalls += 1; return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 1 }; } });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 15, deepConsolidationInputMaxBytes: 3000 } });
  const entries = [];
  for (let index = 0; index < 15; index += 1) entries.push(await add(store, `第${index}条低预算长记忆。${'记录'.repeat(200)}`, { summary: `低预算 ${index}` }));
  const first = await deep.runConsolidation('batch');
  assert.equal(first.ok, true);
  assert.ok(first.run.inputSize < 15, '首轮输入只容纳部分本批');
  assert.ok(first.run.remaining > 0, '未进入输入的记录必须保留');
  assert.equal(modelCalls, 1);
  let state = await stateOf(store);
  assert.equal(state.consolidation.queue.length, 0);
  assert.equal(state.consolidation.batches.length, 1);
  assert.equal(state.consolidation.batches[0].autoRequests, 1);
  assert.equal(state.consolidation.batches[0].ids.length, first.run.remaining);
  const due = await deep.dueConsolidation();
  assert.equal(due.due, true, '原批次的剩余记录不等待凑满 15 条');
  assert.equal(due.reason, 'batch-record');
  const second = await deep.runConsolidation('batch');
  assert.equal(second.ok, true);
  state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 0, '第二次自动请求清空剩余记录');
  assert.equal(new Set(entries.map((entry) => entry.id)).size, 15);
});

/* ------------------------------ 输出校验 ------------------------------ */

test('输出结构校验：空对象、未知结构、错误类型、伪造/未进入 ID、矛盾结果全部拒绝', () => {
  const batchIds = ['mem-00000001', 'mem-00000002'];
  const candidateIds = ['mem-00000003', 'mem-00000004'];
  const known = new Set([...batchIds, ...candidateIds]);
  const entryTimes = new Map([
    ['mem-00000001', 1000], ['mem-00000002', 2000],
    ['mem-00000003', 500], ['mem-00000004', 900],
  ]);
  const validate = (parsed, opts = {}) => validateConsolidationBatchPlan(parsed, opts.known ?? known, { batchIds, entryTimes, maxOps: 16, ...opts.extra });

  assert.equal(validate({ noChanges: true }).valid, true);
  assert.equal(validate({ noChanges: false, associations: [{ from: batchIds[0], to: candidateIds[0], reason: '相关' }] }).valid, true);
  assert.equal(validate({ noChanges: false, corrections: [{ oldId: candidateIds[0], newId: batchIds[1], reason: '明确更正', explicit: true }] }).valid, true);
  assert.equal(validate({ noChanges: false, duplicates: [{ ids: [batchIds[0], candidateIds[0]], reason: '重复' }] }).valid, true);

  const invalid = [
    ['空对象', {}],
    ['未知结构', { bad: true }],
    ['数组根节点', []],
    ['noChanges=false 但无操作', { noChanges: false }],
    ['noChanges 类型错误', { noChanges: 'true' }],
    ['未知根字段', { noChanges: true, extra: 1 }],
    ['数组字段类型错误', { noChanges: false, associations: 'x' }],
    ['原因字段类型错误', { noChanges: false, associations: [{ from: batchIds[0], to: candidateIds[0], reason: 3 }] }],
    ['伪造 ID', { noChanges: false, associations: [{ from: batchIds[0], to: 'mem-ffffffff', reason: 'x' }] }],
    ['未进入输入的 ID', { noChanges: false, associations: [{ from: batchIds[0], to: 'mem-00000009', reason: 'x' }] }, new Set(batchIds)],
    ['noChanges 与操作冲突', { noChanges: true, associations: [{ from: batchIds[0], to: candidateIds[0], reason: 'x' }] }],
    ['合法操作混合非法操作', { noChanges: false, associations: [{ from: batchIds[0], to: candidateIds[0], reason: 'ok' }, { from: batchIds[0], to: 'mem-ffffffff', reason: 'bad' }] }],
  ];
  for (const [label, parsed, customKnown] of invalid) {
    const plan = validate(parsed, customKnown ? { known: customKnown } : {});
    assert.equal(plan.valid, false, label);
    assert.ok(plan.errors.length > 0, `${label} 必须记录错误`);
  }

  // 旧旧、反向、时间不明确：保留原记忆，只记建议。
  const oldOld = validate({ noChanges: false, corrections: [{ oldId: candidateIds[0], newId: candidateIds[1], reason: '旧旧', explicit: true }] });
  assert.equal(oldOld.valid, true);
  assert.equal(oldOld.corrections.length, 0);
  assert.ok(oldOld.suggestions.some((item) => item.cause === 'new-not-in-batch'));
  const reverse = validate({ noChanges: false, corrections: [{ oldId: batchIds[1], newId: batchIds[0], reason: '反向', explicit: true }] });
  assert.equal(reverse.valid, true);
  assert.equal(reverse.corrections.length, 0);
  assert.ok(reverse.suggestions.some((item) => item.cause === 'direction'));
  const ambiguous = validate({ noChanges: false, corrections: [{ oldId: candidateIds[2] ?? 'mem-00000005', newId: batchIds[1], reason: 'x', explicit: true }] });
  assert.equal(ambiguous.valid, false, '输入里没有的 ID 是错误，不是模糊时间');
  const sameTime = new Map(entryTimes);
  sameTime.set(candidateIds[0], 2000);
  const ambiguousSame = validateConsolidationBatchPlan(
    { noChanges: false, corrections: [{ oldId: candidateIds[0], newId: batchIds[1], reason: 'x', explicit: true }] },
    known,
    { batchIds, entryTimes: sameTime, maxOps: 16 },
  );
  assert.equal(ambiguousSame.corrections.length, 0);
  assert.ok(ambiguousSame.suggestions.some((item) => item.cause === 'ambiguous-time'));
});

test('无效模型输出：noChanges:true 与操作冲突时不执行任何操作，累计两次后延期', async (t) => {
  const entries = [];
  const made = makeCurator({ plan: () => ({ noChanges: true, associations: [{ from: entries[0].id, to: entries[1].id, reason: '冲突' }] }) });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  entries.push(...(await addMany(store, 2)));
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVALID_PLAN');
  assert.equal(result.requests, 2);
  assert.equal((await store.get(entries[0].id)).related.includes(entries[1].id), false);
  const state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 1);
  assert.equal(state.consolidation.batches[0].deferred, true);
});

/* ------------------------------ 替代方向 ------------------------------ */

test('替代：旧候选被新批记忆明确更正可执行；newId 必须在本批，且旧记录更早', async (t) => {
  let plan = { noChanges: true };
  let retriever = null;
  const made = makeCurator({ plan: () => plan });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  const old = await add(store, '旧记忆：用户以前每天喝茶。', { summary: '以前喝茶', createdAt: '2026-12-01T10:00:00+08:00' });
  await deep.runConsolidation('manual');
  const fresh = await addMany(store, 2, '新批次');
  retriever = { async recall(query, options) { return { hits: [{ source: 'active', id: old.id, sim: 0.99 }].filter((hit) => options.accept(hit)) }; } };
  deep.retriever = retriever;
  plan = { noChanges: false, duplicates: [], corrections: [{ oldId: old.id, newId: fresh[1].id, reason: '新记忆明确更正', explicit: true }], associations: [] };
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, true);
  assert.equal(result.run.superseded, 1);
  assert.equal((await store.get(old.id)).validity, 'historical');
  assert.equal((await store.get(fresh[1].id)).supersedes, old.id);
});

/* ------------------------------ 部分写入 ------------------------------ */

test('部分写入：link 第一处失败、恢复中再次失败、最终补齐；始终不重复调用模型', async (t) => {
  const entries = [];
  const made = makeCurator({ plan: () => ({ noChanges: false, duplicates: [], corrections: [], associations: [{ from: entries[0].id, to: entries[1].id, reason: '相关' }] }) });
  const { deep, store, memoir } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  entries.push(...(await addMany(store, 2)));
  const originalUpdate = store.update.bind(store);
  let fail = true;
  store.update = async (id, patch, reason) => {
    if (fail && reason === `link:${entries[1].id}`) throw new Error('模拟第一次写入失败');
    return originalUpdate(id, patch, reason);
  };
  const first = await deep.runConsolidation('manual');
  assert.equal(first.ok, false);
  assert.equal(first.code, 'LOCAL_WRITE_FAILED');
  assert.equal((await store.get(entries[0].id)).related.length, 0);
  const deep2 = new DeepMemoryService({ store, memoir, curator: made.curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 }, logger: { warn: () => {} }, now: NOW });
  await deep2.init();
  const second = await deep2.runConsolidation('manual');
  assert.equal(second.ok, false, '恢复过程中再次失败仍须保留批次');
  assert.equal(made.calls.length, 1);
  fail = false;
  const third = await deep2.runConsolidation('manual');
  assert.equal(third.ok, true);
  assert.equal(made.calls.length, 1, '补齐本地写入不得再次请求模型');
  assert.deepEqual((await store.get(entries[0].id)).related, [entries[1].id]);
  assert.deepEqual((await store.get(entries[1].id)).related, [entries[0].id]);
  assert.equal((await stateOf(store)).consolidation.batches.length, 0);
});

test('部分写入：supersede 第一处失败后保留计划，重启补齐且不重复调用模型', async (t) => {
  const entries = [];
  const made = makeCurator({ plan: () => ({ noChanges: false, duplicates: [], corrections: [{ oldId: entries[0].id, newId: entries[1].id, reason: '明确更正', explicit: true }], associations: [] }) });
  const { deep, store, memoir } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  entries.push(...(await addMany(store, 2)));
  const originalUpdate = store.update.bind(store);
  let fail = true;
  store.update = async (id, patch, reason) => {
    if (fail && reason === `supersede-by:${entries[1].id}`) throw new Error('模拟旧条目写入失败');
    return originalUpdate(id, patch, reason);
  };
  const first = await deep.runConsolidation('manual');
  assert.equal(first.ok, false);
  assert.equal((await store.get(entries[0].id)).validity, 'current');
  fail = false;
  const deep2 = new DeepMemoryService({ store, memoir, curator: made.curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 }, logger: { warn: () => {} }, now: NOW });
  await deep2.init();
  const again = await deep2.runConsolidation('manual');
  assert.equal(again.ok, true);
  assert.equal(made.calls.length, 1);
  assert.equal((await store.get(entries[0].id)).supersededBy, entries[1].id);
  assert.equal((await store.get(entries[1].id)).supersedes, entries[0].id);
});

test('持久化失败：请求预算写入失败时不发出模型请求', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  await addMany(store, 2);
  const original = deep._writeState.bind(deep);
  deep._writeState = async (patch, options) => {
    if (options?.strict && patch.consolidation?.batches?.some((record) => record.autoRequests === 1)) throw new Error('模拟请求预算落盘失败');
    return original(patch, options);
  };
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STATE_WRITE_FAILED');
  assert.equal(made.calls.length, 0, '预算未持久化成功前不得调用模型');
});

test('持久化失败：本地写入前计划落盘失败时不执行任何 store 写入', async (t) => {
  const entries = [];
  const made = makeCurator({ plan: () => ({ noChanges: false, duplicates: [], corrections: [], associations: [{ from: entries[0].id, to: entries[1].id, reason: '相关' }] }) });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  entries.push(...(await addMany(store, 2)));
  const original = deep._writeState.bind(deep);
  deep._writeState = async (patch, options) => {
    if (options?.strict && patch.consolidation?.batches?.some((record) => record.phase === 'apply')) throw new Error('模拟计划落盘失败');
    return original(patch, options);
  };
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STATE_WRITE_FAILED');
  assert.equal(made.calls.length, 1);
  assert.equal((await store.get(entries[0].id)).related.length, 0, '计划未落盘不得先写记忆');
});

test('持久化失败：完成批次时落盘失败必须可见，重启后无模型调用完成收尾', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store, memoir } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  await addMany(store, 2);
  const original = deep._writeState.bind(deep);
  let failed = false;
  deep._writeState = async (patch, options) => {
    if (!failed && options?.strict && Array.isArray(patch.consolidation?.batches) && patch.consolidation.batches.length === 0) {
      failed = true;
      throw new Error('模拟完成状态落盘失败');
    }
    return original(patch, options);
  };
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STATE_WRITE_FAILED');
  assert.equal(made.calls.length, 1);
  const state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 1, '完成失败不得移除批次');
  const deep2 = new DeepMemoryService({ store, memoir, curator: made.curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 }, logger: { warn: () => {} }, now: NOW });
  await deep2.init();
  const again = await deep2.runConsolidation('manual');
  assert.equal(again.ok, true);
  assert.equal(made.calls.length, 1, '收尾恢复不得重复请求模型');
  assert.equal((await stateOf(store)).consolidation.batches.length, 0);
});

/* ------------------------------ 请求预算 ------------------------------ */

test('请求计数：一次调用实际发生两次底层请求时按 2 计，不再发第二次调用', async (t) => {
  let calls = 0;
  const made = makeCurator({ respond: () => { calls += 1; return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 2 }; } });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  await addMany(store, 2);
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, true);
  assert.equal(result.run.requests, 2);
  assert.equal(calls, 1, '适配器内部重试已由 requests=2 表达，不再额外发调用');
});

test('请求预算：自动两次后延期；手动每次最多两次且单独记录，不刷新自动预算', async (t) => {
  const made = makeCurator({ error: Object.assign(new Error('超时'), { code: 'LLM_TIMEOUT' }) });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  await addMany(store, 2);
  const auto = await deep.runConsolidation('batch');
  assert.equal(auto.ok, false);
  assert.equal(auto.requests, 2);
  assert.equal(made.calls.length, 2);
  let state = await stateOf(store);
  assert.equal(state.consolidation.batches[0].autoRequests, 2);
  assert.equal(state.consolidation.batches[0].deferred, true);
  const manual1 = await deep.runConsolidation('manual');
  assert.equal(manual1.ok, false);
  assert.equal(manual1.requests, 2);
  state = await stateOf(store);
  assert.equal(state.consolidation.batches[0].autoRequests, 2, '手动重试不刷新自动预算');
  assert.equal(state.consolidation.batches[0].manualRequests, 2);
  const manual2 = await deep.runConsolidation('manual');
  assert.equal(manual2.ok, false);
  state = await stateOf(store);
  assert.equal(state.consolidation.batches[0].autoRequests, 2);
  assert.equal(state.consolidation.batches[0].manualRequests, 4);
  assert.equal(made.calls.length, 6, '2 次自动 + 2 次手动×2 次请求');
});

test('请求预算：连续无效 JSON 也在同一批累计两次后延期', async (t) => {
  const made = makeCurator({ respond: () => ({ text: '这不是 JSON', finishKind: 'completed', requests: 1 }) });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  await addMany(store, 2);
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'JSON_PARSE_FAILED');
  assert.equal(result.requests, 2);
  assert.equal(made.calls.length, 2);
  assert.equal((await stateOf(store)).consolidation.batches[0].deferred, true);
});

/* ------------------------------ D6 真实 stream finish ------------------------------ */

function streamCurator(dir, chunks, config = {}) {
  return new CuratorService({
    store: { memoryDir: dir },
    llm: { async *stream() { for (const chunk of chunks) yield chunk; } },
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    config: { curatorTimeoutMs: 5000, ...config },
  });
}

test('D6 stream finish：stop 成功并保留 usage；兼容 reason / finish / 旧形状', async (t) => {
  const dir = await makeTempDir(t);
  const usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 };
  for (const [label, finishChunk] of [
    ['reason', { type: 'finish', reason: { kind: 'stop' } }],
    ['finish', { type: 'finish', finish: { kind: 'stop' } }],
    ['kind', { type: 'finish', kind: 'stop' }],
  ]) {
    const curator = streamCurator(dir, [
      { type: 'text-delta', text: '{"noChanges":true}' },
      { type: 'usage', usage },
      finishChunk,
    ]);
    const result = await curator.callLlm('system', 'user', 100, 'd6', { singleAttempt: true, maxRequests: 1 });
    assert.equal(result.text, '{"noChanges":true}', label);
    assert.equal(result.finishKind, 'stop', label);
    assert.deepEqual(result.tokenUsage, usage, `${label} 的 usage 必须保留`);
  }
});

test('D6 stream finish：正文存在但 max-tokens/error/aborted 必须按对应错误处理', async (t) => {
  const dir = await makeTempDir(t);
  const cases = [
    [{ kind: 'max-tokens' }, 'LLM_TRUNCATED'],
    [{ kind: 'error', failure: { message: 'boom' } }, 'LLM_PROVIDER_ERROR'],
    [{ kind: 'aborted' }, 'LLM_ABORTED'],
  ];
  for (const [reason, expected] of cases) {
    const curator = streamCurator(dir, [
      { type: 'text-delta', text: '{"noChanges":true}' },
      { type: 'finish', reason },
    ]);
    await assert.rejects(
      () => curator.callLlm('system', 'user', 100, 'd6', { singleAttempt: true, maxRequests: 1 }),
      (error) => error?.code === expected && error?.requests === 1,
      `${reason.kind} 应返回 ${expected}`,
    );
  }
});

/* ------------------------------ D7 冷库只读 ------------------------------ */

test('D7 冷库只读：归档候选参与替代时不改旧记忆、不产生新条目关联、不进入重试', async (t) => {
  const made = makeCurator();
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  const archived = await add(store, '旧记忆：归档的雨天钢琴经历。', { summary: '归档钢琴', createdAt: '2026-12-01T10:00:00+08:00' });
  await store.archiveActive(archived.id, '测试归档');
  const fresh = await addMany(store, 2, '新批次');
  made.curator.callLlm = async (system, text) => {
    made.calls.push({ purpose: 'memory-deep-consolidate' });
    return { text: JSON.stringify({ noChanges: false, duplicates: [], corrections: [{ oldId: archived.id, newId: fresh[0].id, reason: '明确更正', explicit: true }], associations: [] }), finishKind: 'completed', requests: 1 };
  };
  deep.retriever = { async recall(query, options) { return { hits: [{ source: 'archive', id: archived.id, sim: 0.99 }].filter((hit) => options.accept(hit)) }; } };
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, true);
  assert.equal(result.run.superseded, 0, '归档只读不得执行替代');
  assert.ok(result.run.skippedOps >= 1);
  assert.equal((await store.get(archived.id)).validity, 'current');
  assert.equal((await store.get(fresh[0].id)).supersedes ?? '', '');
  const state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 0, '跳过原因已记录，不进入无限重试');
});

for (const [name,text,valid] of [
  ['数组','[{"noChanges":true}]',false],
  ['截断数组','[{"noChanges":true}',false],
  ['多余正文','{"noChanges":true} trailing',false],
  ['完整 JSON 围栏','```json\n{"noChanges":true}\n```',true],
]) test('整合完整响应 '+name,async t=>{
  const made=makeCurator({respond:()=>({text,requests:1})});
  const {deep,store}=await setup(t,{curator:made.curator,config:{deepConsolidationBatchSize:2}});
  await addMany(store,2);
  const result=await deep.runConsolidation('batch');
  assert.equal(result.ok,valid);
  assert.equal(made.calls.length,valid?1:2);
  if(!valid) {
    const [batch]=(await stateOf(store)).consolidation.batches;
    assert.equal(batch.deferred,true);
    assert.equal(batch.autoRequests,2);
    assert.deepEqual(batch.ids,["mem-00000001","mem-00000002"]);
  }
});

for(const kind of ['error','aborted','max-tokens','stop']) test('去参重试检查结束状态 '+kind,async t=>{
  const curator=streamCurator(await makeTempDir(t),[]);
  let calls=0;
  curator.llm.stream=async function*(){
    if(++calls===1) throw Error('UNSUPPORTED_REASONING_EFFORT');
    yield {type:'text-delta',text:'{"noChanges":true}'};
    yield {type:'finish',reason:{kind}};
  };
  const p=curator.callLlm('s','u',100,'retry',{singleAttempt:true,maxRequests:2,reasoningEffort:'low'});
  if(kind==='stop') assert.equal((await p).finishKind,'stop');
  else await assert.rejects(p,e=>e.code===({error:'LLM_PROVIDER_ERROR',aborted:'LLM_ABORTED','max-tokens':'LLM_TRUNCATED'})[kind] && e.requests===2);
  assert.equal(calls,2);
});

for(const before of [true,false]) test('认证失败请求统计 '+(before?'准备阶段':'已调用适配器'),async t=>{
  const curator=streamCurator(await makeTempDir(t),[]);
  let calls=0;
  if(before) curator.llm.prepareCall=async()=>{throw Error('ACCOUNT_SIGN_IN_REQUIRED')};
  curator.llm.stream=async function*(){calls++;throw Error('401 unauthorized')};
  const {deep,store}=await setup(t,{curator,config:{deepConsolidationBatchSize:2}});
  await addMany(store,2);
  const result=await deep.runConsolidation('batch');
  assert.equal(calls,before?0:1);
  assert.equal(result.requests,calls);
  assert.equal((await stateOf(store)).consolidation.batches[0].autoRequests,calls);
});

for(const relation of ['link','supersede']) test('保存计划后修改内容，重启拒绝过期操作 '+relation,async t=>{
  const entries=[];
  const made=makeCurator({plan:()=>({noChanges:false,...(relation==='link'
    ? {associations:[{from:entries[0].id,to:entries[1].id}]}
    : {corrections:[{oldId:entries[0].id,newId:entries[1].id,explicit:true,reason:'明确更正'}]})})});
  const config={deepConsolidationBatchSize:2};
  const {deep,store,memoir}=await setup(t,{curator:made.curator,config});
  entries.push(...await addMany(store,2));
  const update=store.update.bind(store);
  store.update=async()=>{throw Error('模拟首次写入失败')};
  assert.equal((await deep.runConsolidation('manual')).code,'LOCAL_WRITE_FAILED');
  store.update=update;
  await update(entries[1].id,{content:'另一件事，明天买苹果'},'edit');
  const again=new DeepMemoryService({store,memoir,curator:made.curator,config,now:NOW});
  await again.init();
  const r=await again.runConsolidation('manual');
  assert.equal((await store.get(entries[0].id)).validity,'current');
  assert.deepEqual((await store.get(entries[0].id)).related,[]);
  assert.equal(r.run.skippedOps,1);
  assert.equal(made.calls.length,1);
});
