/**
 * 子代理 B 独立复核：复核中发现的缺陷（保留失败断言，详见 docs/test-review-B.md「发现的缺陷」）。
 *
 * 运行：node --test test/subagent-b-defects.test.js
 * 预期：本文件中标有 DEFECT-n 的用例在当前源码上【失败】，失败即缺陷复现；修复后应全部转绿。
 * 其余用例（无 DEFECT 标记）是对缺陷边界的“正常侧”断言，应当通过。
 *
 * 缺陷摘要：
 * - DEFECT-1 Deep 新增游标：同一毫秒（同 ts）的新增分多次同步到达时，已处理过的同 ts 条目会被重新入队。
 * - DEFECT-2 Deep 新增游标：journal 时间戳倒序（时钟回拨）的新增事件永远不会进入待整合队列（静默丢失）。
 * - DEFECT-3 Deep 整合 supersede 部分提交：旧条目已标记 historical、新条目的 supersedes/related 未写入时，
 *         重跑同一批会把该操作视为“已执行”而跳过，永不修复。
 * - DEFECT-4（2.4.1 既有边界，非 2.4.2 引入）遗忘保护：被遗忘段落若含 [mem-xxxxxxxx] 引用，
 *         自动综合以“隐藏引用”形式原样写回时不会被 SUMMARY_FORGOTTEN_REINTRODUCED 拦截。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService } from '../lib/deepmem.js';
import { CuratorService } from '../lib/curator.js';
import { makeTempDir, fixedNow, sequenceIds } from './helpers.js';

const NOW = () => new Date('2026-12-30T12:00:00+08:00');
const WORKSPACE = 'C:\\memory-workspace';

function makeCurator(options = {}) {
  const calls = [];
  const curator = {
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text, maxTokens, purpose, controls });
      return { text: JSON.stringify(typeof options.plan === 'function' ? options.plan(calls.length, String(text)) : (options.plan ?? { noChanges: true })), finishKind: 'completed', requests: 1 };
    },
  };
  return { curator, calls };
}

/** 可控 journal 时钟：store.journal 的 ts 由 journalNow() 决定，便于构造“同毫秒 / 倒序”事件。 */
async function setup(t, { curator, config = {}, journalNow = null } = {}) {
  const dir = await makeTempDir(t);
  const store = new MemoryStore({ memoryDir: dir, now: NOW, idFactory: sequenceIds() });
  await store.init();
  const originalJournal = store.journal.bind(store);
  const clock = { value: journalNow ?? (() => new Date()) };
  store.journal = (event) => originalJournal({ ...event, ts: clock.value().toISOString() });
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationRunsPerDay: 100, ...config }, logger: { warn: () => {} }, now: NOW });
  await deep.init();
  return { dir, store, memoir, deep, clock };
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

/* ------------------------------------------------------------------ DEFECT-1 / DEFECT-2 */

test('DEFECT-1 同毫秒多条新增分多次同步：已处理过的同 ts 条目不应在后续同 ts 新增到来时重新入队', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  // 所有 journal add 事件落在同一毫秒（Curator / Deep 增量在一轮里连续 store.add 时会出现）
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 3 }, journalNow: () => new Date('2026-12-30T04:00:00.000Z') });
  await addMany(store, 3, '第一批');
  assert.equal((await deep.dueConsolidation()).pending, 3);
  const run = await deep.runConsolidation('manual');
  assert.equal(run.ok, true);
  assert.equal(run.run.size, 3);
  assert.deepEqual((await stateOf(store)).consolidation.queue, [], '第一批处理完应为空');

  // 第二次同步：新增 d（同 ts）
  const [d] = await addMany(store, 1, '第二批');
  assert.equal((await deep.dueConsolidation()).pending, 1, '只应入队 d');
  let state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, [d.id]);
  assert.equal(state.consolidation.addCursor.ts, '2026-12-30T04:00:00.000Z');
  // 修复后游标以 journal 字节偏移为主（同 ts 的 ids 只作参考，累积保留该 ts 下已见过的全部 ID）
  assert.ok(Number(state.consolidation.addCursor.offset) > 0, '游标记录已扫描的 journal 字节偏移');
  assert.ok(state.consolidation.addCursor.ids.includes(d.id));

  // 第三次同步：新增 e（同 ts）。期望队列 = [d, e]；实际 = [d, a, b, c, e]（a/b/c 已处理却被重新入队）
  const [e] = await addMany(store, 1, '第三批');
  const due = await deep.dueConsolidation();
  state = await stateOf(store);
  assert.deepEqual(
    state.consolidation.queue,
    [d.id, e.id],
    `已处理的同 ts 条目被重新入队：实际队列 ${JSON.stringify(state.consolidation.queue)}，期望仅含 ${d.id} 与 ${e.id}`,
  );
  assert.equal(due.pending, 2);
  // 不应再次为已处理条目发起模型请求
  await deep.runConsolidation('manual');
  assert.equal(made.calls.length, 2, '只应处理两批');
});

test('DEFECT-1 对照：同 ts 新增在同一次同步内到达（既有用例的形态）不会重复入队——说明既有测试未覆盖跨同步场景', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 10 }, journalNow: () => new Date('2026-12-30T04:00:00.000Z') });
  const [a, b, c] = await addMany(store, 3);
  assert.equal((await deep.dueConsolidation()).pending, 3);
  // 再追加同 ts 的两条，一次同步内到达：既有测试只测了这种形态
  const [d, e] = await addMany(store, 2);
  assert.equal((await deep.dueConsolidation()).pending, 5);
  const state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, [a.id, b.id, c.id, d.id, e.id]);
  assert.equal(new Set(state.consolidation.queue).size, 5, '同一次同步内不重复');
});

test('DEFECT-2 journal 时间戳倒序（时钟回拨）的新增事件应进入队列而非被静默跳过', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  let current = new Date('2026-12-30T04:00:00.000Z');
  const { deep, store, clock } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 10 } });
  clock.value = () => current;
  const [a] = await addMany(store, 1, '正常');
  assert.equal((await deep.dueConsolidation()).pending, 1);
  // 时钟回拨 1 秒后写入的新增（journal 仍然追加在末尾，ts 却更早）
  current = new Date('2026-12-30T03:59:59.000Z');
  const [late] = await addMany(store, 1, '回拨');
  const due = await deep.dueConsolidation();
  assert.equal(due.pending, 2, `倒序新增应入队（设计：按写入顺序取最早未处理条目）；实际 pending=${due.pending}，队列=${JSON.stringify((await stateOf(store)).consolidation.queue)}`);
  assert.ok((await stateOf(store)).consolidation.queue.includes(late.id));
  // 回拨后再正常写入，游标不能把回拨条目“追上”后丢失
  current = new Date('2026-12-30T04:00:01.000Z');
  const [after] = await addMany(store, 1, '恢复');
  assert.equal((await deep.dueConsolidation()).pending, 3);
  assert.deepEqual(new Set((await stateOf(store)).consolidation.queue), new Set([a.id, late.id, after.id]));
});

/* ------------------------------------------------------------------ DEFECT-3 */

test('DEFECT-3 supersede 部分提交（旧条目已 historical、新条目 supersedes/related 未写）后重跑同一批应补齐新条目', async (t) => {
  let ids = null;
  const made = makeCurator({
    plan: () => (ids ? { noChanges: false, duplicates: [], corrections: [{ oldId: ids[0], newId: ids[1], reason: '明确更正', explicit: true }], associations: [] } : { noChanges: true }),
  });
  const { deep, store, memoir } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  const entries = await addMany(store, 2, '替代');
  ids = entries.map((entry) => entry.id);
  // 让第二次写入（新条目的 supersedes/related）失败一次
  const originalUpdate = store.update.bind(store);
  let failedOnce = false;
  store.update = async (id, patch, reason) => {
    if (!failedOnce && reason === `supersedes:${ids[0]}`) { failedOnce = true; throw new Error('模拟第二次写入失败'); }
    return originalUpdate(id, patch, reason);
  };
  const first = await deep.runConsolidation('manual');
  assert.equal(first.ok, false, '真实写入失败不得报告成功');
  assert.equal(first.code, 'LOCAL_WRITE_FAILED');
  assert.ok(first.run?.errors?.some((item) => /替代失败/.test(item)) || first.error.includes('替代失败'), '第二次写入失败应被记录');
  const oldEntry = await store.get(ids[0]);
  const newEntry = await store.get(ids[1]);
  assert.equal(oldEntry.validity, 'historical', '第一次写入已生效');
  assert.equal(oldEntry.supersededBy, ids[1]);
  assert.equal(newEntry.supersedes ?? '', '', '第二次写入失败，新条目尚未记录 supersedes（部分提交）');
  assert.deepEqual(newEntry.related ?? [], []);

  // 重启恢复：批次记录里保留了已验证计划；不得手工改队列或 appliedOps。
  store.update = originalUpdate;
  const deep2 = new DeepMemoryService({ store, memoir, curator: made.curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 }, logger: { warn: () => {} }, now: NOW });
  await deep2.init();
  const beforeRetry = JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(beforeRetry.consolidation.batches.length, 1, '部分提交后保留批次');
  assert.equal(beforeRetry.consolidation.batches[0].phase, 'apply');
  assert.ok(beforeRetry.consolidation.batches[0].plan, '已验证计划持久化');
  const again = await deep2.runConsolidation('manual');
  assert.equal(again.ok, true);
  assert.equal(made.calls.length, 1, '恢复本地写入不得重复请求模型');
  const repaired = await store.get(ids[1]);
  assert.equal(repaired.supersedes, ids[0], `重跑应补齐新条目的 supersedes（实际 ${JSON.stringify(repaired.supersedes ?? null)}；lastBatch=${JSON.stringify(again.run.errors)}）`);
  assert.ok((repaired.related ?? []).includes(ids[0]), '重跑应补齐新条目与旧条目的关联');
  const oldAgain = await store.get(ids[0]);
  assert.equal(oldAgain.supersededBy, ids[1], '重跑不改变旧条目已正确的替代指向');
});

/* ------------------------------------------------------------------ DEFECT-4 */

test('DEFECT-4（2.4.1 既有）被遗忘段落含 [mem-xxxxxxxx] 引用时，自动综合原样写回应被遗忘保护拦截', { todo: '2.4.1 既有边界：hideLongTermCitations 改写引用后与遗忘清单逐字比对失配；本轮只记录、不扩大修改范围（见 docs/implementation-notes.md 已知问题）' }, async (t) => {
  const dir = await makeTempDir(t);
  const memoryDir = path.join(dir, 'memories');
  const store = new MemoryStore({ memoryDir, idFactory: sequenceIds(), now: fixedNow(), maxActiveMemories: 500 });
  await store.init();
  const [a, b] = await addMany(store, 2, '遗忘');
  const forgottenLine = `- 旧说法：用户讨厌合成测试，以后不要再提。[${a.id}]`;
  const keptLine = `- 用户喜欢慢节奏的钢琴曲。[${b.id}]`;
  await store.writeSummary(['# 示例长期记忆', '', forgottenLine, keptLine].join('\n'), { mode: 'auto' });
  const removed = await store.forgetLongTermBlock({ text: forgottenLine, reason: '用户按段遗忘' });
  assert.equal(removed.changed, true);
  const scrubbed = await store.readSummary();
  assert.equal(scrubbed.includes('旧说法'), false);
  assert.ok((await store.longTermForgotten()).some((item) => item.text.includes('旧说法')), '遗忘清单应记录该段（含引用）');

  let captured = '';
  const curator = new CuratorService({
    store,
    sessionQuery: { async listSessions() { return []; }, async readSession() { throw new Error('no sessions'); } },
    llm: {
      async generate({ system, text, messages }) {
        if (!String(system).includes('长期记忆策展人')) return '{"operations":[],"needsConfirmation":[]}';
        captured = String(messages?.[0]?.content?.[0]?.text ?? text ?? '');
        // 模型把被遗忘段落原样写回（引用仍为可见的 [mem-...] 形式，与遗忘清单逐字一致）
        return `${scrubbed}\n${forgottenLine}`;
      },
    },
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    privateWorkspace: WORKSPACE,
    config: { curatorEnabled: true, curatorBackfill: true, longTermMode: 'apply', autoSummary: true, scopeMaxBytes: 12000, scopeMaxTokens: 4000 },
  });
  await curator.init();
  await assert.rejects(
    () => curator.synthesizeLongTerm('manual'),
    (error) => error.code === 'SUMMARY_FORGOTTEN_REINTRODUCED',
    '被遗忘段落（含引用）被写回时应拒绝',
  );
  assert.equal(await store.readSummary(), scrubbed, '旧摘要保留');
  assert.ok(captured.length > 0);
});
