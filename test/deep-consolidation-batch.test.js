/**
 * 2.4.2 阶段三：Deep 周期整合 = 每 batchSize（默认 15）条真实新增短期记忆处理一批。
 * - 新增口径来自 journal 的 add 事件（store.add 成功提交），更新/关联/归档/恢复/回滚/历史导入不计；
 * - 单阶段结构化分析，只读本批 + 有限候选；每批最多 2 次底层请求；
 * - 每原始批次自动累计 2 次请求后延期；批次冻结、不轮转、不阻塞后续批次；每日额度按批次启动计；
 * - 部分提交：计划持久化、重启复用、appliedOps 严格标记与幂等补齐。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService, buildConsolidateBatchInput, validateConsolidationBatchPlan, DEEP_CONSOLIDATE_BATCH_SYSTEM_PROMPT } from '../lib/deepmem.js';
import { makeTempDir } from './helpers.js';

const NOW = () => new Date('2026-12-30T12:00:00+08:00');

function makeCurator(options = {}) {
  const calls = [];
  const curator = {
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text, maxTokens, purpose, controls });
      if (options.error) throw new Error(options.error);
      if (options.stream) return options.stream(calls.length);
      return { text: JSON.stringify(typeof options.plan === 'function' ? options.plan(calls.length, String(text)) : (options.plan ?? { noChanges: true })), finishKind: options.finishKind ?? 'completed', requests: 1 };
    },
  };
  return { curator, calls };
}

async function setup(t, { curator, config = {}, maxActiveMemories = 500, retriever = null } = {}) {
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({ memoryDir: dir, now: NOW, idFactory: () => `mem-${String(++seq).padStart(8, '0')}`, maxActiveMemories, rawArchiveMaxBytes: 900000 });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationRunsPerDay: 100, ...config }, logger: { warn: () => {} }, now: NOW });
  deep.retriever = retriever;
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

test('边界：0 / 14 / 15 / 16 / 30 / 31 条新增的到期与批次切分', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep } = await setup(t, { curator: made.curator });
  assert.equal((await deep.dueConsolidation()).due, false, '0 条不到期');
  await addMany(deep.store, 14);
  let due = await deep.dueConsolidation();
  assert.equal(due.due, false);
  assert.equal(due.pending, 14);
  await addMany(deep.store, 1);
  due = await deep.dueConsolidation();
  assert.equal(due.due, true, '15 条到期');
  assert.equal(due.pending, 15);
  let result = await deep.runConsolidation('batch');
  assert.equal(result.ok, true);
  assert.equal(result.run.size, 15);
  assert.equal(made.calls.length, 1, '一批一次模型请求');
  assert.equal((await deep.dueConsolidation()).pending, 0);

  // 16 → 处理 15 留 1
  await addMany(deep.store, 16);
  result = await deep.runConsolidation('batch');
  assert.equal(result.run.size, 15);
  due = await deep.dueConsolidation();
  assert.equal(due.due, false);
  assert.equal(due.pending, 1);

  // 30 → 两批；31 → 两批留 1
  await addMany(deep.store, 30);
  const first = await deep.runConsolidation('batch');
  const second = await deep.runConsolidation('batch');
  assert.equal(first.run.size, 15);
  assert.equal(second.run.size, 15);
  assert.equal((await deep.dueConsolidation()).pending, 1);
  await addMany(deep.store, 30);
  await deep.runConsolidation('batch');
  await deep.runConsolidation('batch');
  due = await deep.dueConsolidation();
  assert.equal(due.pending, 1, '31 条 = 两批 15 条，余 1 条等待，不自动形成第三批');
  assert.equal(due.due, false);
  assert.equal(made.calls.length, 6);
});

test('活跃库始终封顶：旧条目转入冷库后，新增仍按真实新增计数；归档条目仍是合法来源', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({ memoryDir: dir, now: NOW, idFactory: () => `mem-${String(++seq).padStart(8, '0')}`, maxActiveMemories: 20, rawArchiveMaxBytes: 900000 });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  // 20 条为启用前历史（与生产 500 条封顶同一机制，测试用 20 条上限以控制耗时）
  const initial = await addMany(store, 20, '初始');
  assert.equal((await store.listActive()).length, 20);
  assert.equal((await store.listArchived()).length, 0);
  const deep = new DeepMemoryService({ store, memoir, curator: made.curator, config: { deepConsolidationRunsPerDay: 100 }, logger: { warn: () => {} }, now: NOW });
  await deep.init();
  const added = await addMany(store, 15, '新增');
  // 20 上限：15 条新增把最早的 15 条挤进冷库
  assert.equal((await store.listActive()).length, 20);
  assert.equal((await store.listArchived()).length, 15);
  const due = await deep.dueConsolidation();
  assert.equal(due.due, true, '按 journal 真实新增计数，不受活跃库总数不变影响');
  assert.equal(due.pending, 15);
  const result = await deep.runConsolidation('batch');
  assert.equal(result.run.size, 15);
  const input = String(made.calls[0].text);
  for (const entry of added) assert.ok(input.includes(entry.id), `本批应包含新增 ${entry.id}`);
  for (const entry of initial) assert.equal(input.includes(entry.content), false, '未检索到的旧条目正文不得进入输入');
  // 初始条目里被归档的仍是合法来源，可被关键词检索为候选
  assert.equal((await store.listAll(true, false)).length, 35);
});

test('新增口径：更新、关联、归档、恢复、回滚、历史重建导入、整合自身输出都不计数', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store } = await setup(t, { curator: made.curator });
  const a = await store.add({ content: '口径测试 A', summary: 'A', tags: ['t'] });
  const b = await store.add({ content: '口径测试 B', summary: 'B', tags: ['t'] });
  await store.update(a.id, { content: '口径测试 A（更新）' }, 'test');
  await store.link(a.id, b.id);
  await store.archiveActive(b.id, 'test');
  await store.forget(a.id, 'test');
  await store.restore(a.id);
  const history = await store.revisions(a.id);
  if (history.length > 0) await store.revert(a.id, history[0].rev);
  await store.add({ content: '历史重建导入', summary: '导入', tags: ['t'], sourceType: 'history-rebuild' });
  assert.equal((await deep.dueConsolidation()).pending, 2, '只有两次真实新增计入');
  assert.deepEqual((await stateOf(store)).consolidation.queue, [a.id, b.id]);
  // 候选检索只在需要时读取：未到期不读全库正文
  const statBefore = await stat(path.join(store.memoryDir, 'deepmem.json'));
  assert.ok(statBefore.size < 20000, '状态文件只记录 ID 与进度，不含正文');
});

test('同毫秒多条新增与乱序时间戳都能正确入队（journal 游标带同 ts 的 ID 集合）', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store } = await setup(t, { curator: made.curator });
  // 直接向 journal 追加同 ts 的 add 事件（模拟同秒写入）
  const { appendFile } = await import('node:fs/promises');
  const same = '2026-12-30T04:00:00.000Z';
  const ids = [];
  for (let index = 0; index < 3; index += 1) {
    const entry = await store.add({ content: `同秒 ${index}`, summary: `同秒 ${index}`, tags: ['t'] });
    ids.push(entry.id);
  }
  // 伪造同 ts：把这三条的 journal 记录重写为同一时间戳（仅测试目录）
  const journalPath = path.join(store.memoryDir, 'journal.jsonl');
  const text = await readFile(journalPath, 'utf8');
  const rewritten = text.split('\n').map((line) => {
    if (!line.includes('"op":"add"')) return line;
    const record = JSON.parse(line);
    if (ids.includes(record.id)) return JSON.stringify({ ...record, ts: same });
    return line;
  }).join('\n');
  await (await import('node:fs/promises')).writeFile(journalPath, rewritten, 'utf8');
  // 再追加一条时间戳更早（乱序）的新增事件
  const late = await store.add({ content: '乱序新增', summary: '乱序', tags: ['t'] });
  await appendFile(journalPath, `${JSON.stringify({ ts: '2026-12-30T03:00:00.000Z', op: 'add', id: late.id, sourceType: 'manual' })}\n`, 'utf8');
  const due = await deep.dueConsolidation();
  assert.equal(due.pending, 4, '同秒 3 条 + 乱序 1 条全部入队');
  const state = await stateOf(store);
  assert.equal(new Set(state.consolidation.queue).size, 4, '无重复入队');
  await deep.dueConsolidation();
  assert.equal((await stateOf(store)).consolidation.queue.length, 4, '重复检查不会重复入队');
});

test('重启续跑：队列与游标持久化；新进程只处理基线后的新增', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store, memoir, dir } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 4 } });
  await addMany(store, 6);
  assert.equal((await deep.dueConsolidation()).pending, 6);
  const first = await deep.runConsolidation('batch');
  assert.equal(first.run.size, 4);
  await deep.close();
  // 模拟重启：新实例读取同一目录
  const deep2 = new DeepMemoryService({ store, memoir, curator: made.curator, config: { deepConsolidationBatchSize: 4, deepConsolidationRunsPerDay: 100 }, logger: { warn: () => {} }, now: NOW });
  await deep2.init();
  const due = await deep2.dueConsolidation();
  assert.equal(due.pending, 2, '重启后剩余 2 条仍在队列');
  await addMany(store, 2);
  const result = await deep2.runConsolidation('batch');
  assert.equal(result.run.size, 4, '重启后继续按批次处理');
  assert.equal((await deep2.dueConsolidation()).pending, 0);
  assert.equal(made.calls.length, 2);
  assert.equal(dir.length > 0, true);
});

test('部分提交安全：link 第二次失败不得清空；重启后复用持久化计划补齐，不再调用模型', async (t) => {
  const entries = [];
  const made = makeCurator({
    plan: () => ({ noChanges: false, duplicates: [], corrections: [], associations: [{ from: entries[0].id, to: entries[1].id, reason: '同话题' }, { from: entries[2].id, to: entries[3].id, reason: '同话题' }] }),
  });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 4 } });
  entries.push(...(await addMany(store, 4)));
  // 让 store.link 的第二次 update 抛错一次（模拟第一个写成功、第二个失败）
  const originalUpdate = store.update.bind(store);
  let failedOnce = false;
  let updateCalls = 0;
  store.update = async (id, patch, reason) => {
    updateCalls += 1;
    if (!failedOnce && reason === 'link:mem-00000001') { failedOnce = true; throw new Error('模拟第二次写入失败'); }
    return originalUpdate(id, patch, reason);
  };
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, false, '真实写入失败不得报告成功');
  assert.equal(result.code, 'LOCAL_WRITE_FAILED');
  assert.equal(made.calls.length, 1, '模型只调用一次');
  let state = await stateOf(store);
  assert.equal(state.consolidation.queue.length, 0);
  assert.equal(state.consolidation.batches.length, 1, '批次记录保留，等待本地写入恢复');
  assert.equal(state.consolidation.batches[0].phase, 'apply');
  assert.ok(state.consolidation.batches[0].plan, '已验证的模型计划已持久化');
  const a = await store.get(entries[0].id);
  assert.deepEqual(a.related, [entries[1].id], '第一次写入已生效（单向）');
  const b0 = await store.get(entries[1].id);
  assert.deepEqual(b0.related, [], '第二次写入失败，尚未反向关联');

  // 重启：新实例读取同一状态，不手工改队列、不手工补 appliedOps。
  store.update = originalUpdate;
  const deep2 = new DeepMemoryService({ store, memoir: deep.memoir, curator: made.curator, config: { deepConsolidationBatchSize: 4 }, logger: { warn: () => {} }, now: NOW });
  await deep2.init();
  updateCalls = 0;
  const again = await deep2.runConsolidation('manual');
  assert.equal(again.ok, true);
  assert.equal(made.calls.length, 1, '恢复本地写入不得重新请求模型');
  const b = await store.get(entries[1].id);
  assert.deepEqual(b.related, [entries[0].id], '重跑补齐反向关联');
  assert.deepEqual((await store.get(entries[0].id)).related, [entries[1].id], '重跑不重复写正向关联');
  assert.deepEqual((await store.get(entries[3].id)).related, [entries[2].id]);
  state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 0, '全部操作完成后移除批次记录');
});

test('截断批次累计两次请求后立即延期，不轮转、不阻塞后续批次；手动重试可继续', async (t) => {
  const made = makeCurator();
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 } });
  const first = await addMany(store, 2, '批次A');
  const second = await addMany(store, 2, '批次B');
  assert.equal((await deep.dueConsolidation()).pending, 4);

  // 批次 A：截断 → 重试一次 → 累计 2 次请求 → 延期（不是 3 轮 × 2 次）。
  made.curator.callLlm = async (system, text, maxTokens, purpose, controls) => {
    made.calls.push({ purpose, controls });
    const batchSection = String(text).split('## 相关旧记忆候选')[0];
    if (batchSection.includes('批次A')) return { text: '{"noChanges":fal', finishKind: 'max-tokens', requests: 1 };
    return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 1 };
  };
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LLM_TRUNCATED');
  assert.equal(result.requests, 2);
  assert.equal(made.calls.length, 2, '同一批累计恰好两次底层请求');
  let state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, second.map((entry) => entry.id), '失败批次不轮转回队列，后续批次保持原顺序');
  assert.equal(state.consolidation.batches.length, 1);
  assert.equal(state.consolidation.batches[0].autoRequests, 2);
  assert.equal(state.consolidation.batches[0].deferred, true);
  assert.deepEqual(state.consolidation.batches[0].ids, first.map((entry) => entry.id));
  assert.equal(state.consolidation.batchesToday.count, 1, '失败批次同样消耗每日额度');

  // 延期批次不阻塞后续自动批次。
  assert.equal((await deep.dueConsolidation()).due, true);
  const next = await deep.runConsolidation('batch');
  assert.equal(next.ok, true);
  assert.deepEqual(next.run.ids, second.map((entry) => entry.id));
  assert.equal(made.calls.length, 3);
  state = await stateOf(store);
  assert.equal(state.consolidation.queue.length, 0);
  assert.equal(state.consolidation.batches.length, 1, '批次 A 仍在延期记录中');
  assert.equal((await deep.dueConsolidation()).due, false, 'deferred 不参与自动到期');
  const journal = await readFile(path.join(store.memoryDir, 'journal.jsonl'), 'utf8');
  assert.ok(journal.includes('deep-consolidation-deferred'));

  // 手动明确重试：可以再次请求，但不刷新自动预算。
  made.curator.callLlm = async (system, text, maxTokens, purpose, controls) => {
    made.calls.push({ purpose, controls });
    return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 1 };
  };
  const retry = await deep.runConsolidation('manual');
  assert.equal(retry.ok, true);
  assert.deepEqual(retry.run.ids, first.map((entry) => entry.id));
  assert.equal(made.calls.length, 4);
  state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 0);
  assert.equal(state.consolidation.queue.length, 0);
});

test('每日额度按批次启动计；失败批次消耗额度；额度用完后自动顺延，手动仍可处理', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 2 } });
  await addMany(store, 6);
  const r1 = await deep.runConsolidation('batch');
  const r2 = await deep.runConsolidation('batch');
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const due = await deep.dueConsolidation();
  assert.equal(due.due, false);
  assert.equal(due.reason, 'daily-limit');
  assert.equal(due.pending, 2, '超出额度的批次顺延，不丢失');
  const manual = await deep.runConsolidation('manual');
  assert.equal(manual.ok, true, '手动不受每日额度限制');
  assert.equal((await stateOf(store)).consolidation.batchesToday.count, 2, '手动不占自动额度');
});

test('模型输入规模受限：不读取全库正文；候选来自本地向量/关键词且排除本批与已删除；noChanges 不产生操作', async (t) => {
  const made = makeCurator({
    plan: (n, text) => {
      if (n === 1) return { noChanges: true };
      const ids = [...text.matchAll(/\[?(mem-[0-9a-f]{8})\]?/g)].map((match) => match[1]);
      return {
        noChanges: false,
        duplicates: [],
        corrections: [{ oldId: ids[2], newId: ids[0], reason: '明确更正', explicit: false }],
        associations: [{ from: ids[0], to: ids[1], reason: '相关' }],
      };
    },
  });
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({ memoryDir: dir, now: NOW, idFactory: () => `mem-${String(++seq).padStart(8, '0')}`, maxActiveMemories: 500, rawArchiveMaxBytes: 900000 });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  // 200 条与批次无关的旧记忆（纯希腊字母正文：关键词与向量都不会与中文批次混淆），先于启用存在：正文不得进入输入
  for (let index = 0; index < 200; index += 1) {
    await store.add({ content: `αβγδε ζηθικ λμνξο ${'πρστυφχψω '.repeat(3)}`, summary: `unrelated ${index}`, tags: ['unrelated'], category: 'historical.record' });
  }
  const unrelated = await store.listActive();
  const deep = new DeepMemoryService({ store, memoir, curator: made.curator, config: { deepConsolidationRunsPerDay: 100, deepConsolidationBatchSize: 3, deepConsolidationCandidateMax: 2, deepConsolidationInputMaxBytes: 6000 }, logger: { warn: () => {} }, now: NOW });
  await deep.init();
  const batch = await addMany(store, 6, '批次');
  // 本地向量不可用（retriever=null）→ 关键词降级；关键词检索应只找到少量相关旧记忆
  const r1 = await deep.runConsolidation('batch');
  assert.equal(r1.ok, true);
  const input = String(made.calls[0].text);
  const seen = new Set([...input.matchAll(/mem-[0-9a-f]{8}/g)].map((match) => match[0]));
  assert.equal(seen.size <= 3 + 2, true, '输入只含本批 3 条 + 最多 2 条候选');
  assert.equal(Buffer.byteLength(input, 'utf8') < 6000 + 400, true, '输入受字节预算约束');
  for (const entry of unrelated.slice(0, 50)) assert.equal(input.includes(entry.content), false, '无关旧记忆正文不得进入输入');
  const r2 = await deep.runConsolidation('batch');
  assert.equal(r2.ok, true);
  const input2 = String(made.calls[1].text);
  assert.equal(input2.includes('相关旧记忆候选'), true, '有相关旧记忆时带候选段（最多 2 条）');
  const candidates = [...input2.matchAll(/- \[(mem-[0-9a-f]{8})\] [^\n]*· (A|C)$/gm)].map((match) => match[1]);
  assert.ok(candidates.length >= 1 && candidates.length <= 2);
  // 模型建议：非 explicit 的 correction 只记录为建议；association 生效
  assert.equal(r2.run.suggestions, 1);
  assert.equal(r2.run.links, 1);
  assert.equal(r2.run.superseded, 0);
  const first = await store.get(batch[3].id);
  assert.equal(first.validity, 'current', '证据不足的冲突不得擅自裁决');
});

test('替代关系：explicit 更正生效；旧条目已被其他条目替代或形成反向冲突时只记录不执行', async (t) => {
  let plan = null;
  const made = makeCurator({ plan: () => plan });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 3 } });
  const [oldA, newA, other] = await addMany(store, 3);
  plan = { noChanges: false, duplicates: [], corrections: [{ oldId: oldA.id, newId: newA.id, reason: '明确更正', explicit: true }], associations: [] };
  let result = await deep.runConsolidation('manual');
  assert.equal(result.run.superseded, 1);
  assert.equal((await store.get(oldA.id)).validity, 'historical');
  assert.equal((await store.get(newA.id)).supersedes, oldA.id);
  // 下一批：旧条目已被 newA 替代，再要求 other 替代 oldA → 冲突只记录；other→other 自身关联被忽略
  const [p, q] = await addMany(store, 2, '后续');
  plan = { noChanges: false, duplicates: [], corrections: [{ oldId: oldA.id, newId: other.id, reason: '再次替代', explicit: true }, { oldId: p.id, newId: q.id, reason: '明确更正', explicit: false }], associations: [{ from: other.id, to: other.id, reason: '自关联' }] };
  result = await deep.runConsolidation('manual');
  assert.equal(result.run.superseded, 0);
  assert.ok(result.run.errors.some((item) => /替代跳过/.test(item)));
  assert.equal((await store.get(oldA.id)).supersededBy, newA.id, '不自动改判');
  assert.equal((await store.get(other.id)).validity, 'current');
  // 建议数 = 非 explicit 更正 1 条 + 替代冲突 1 条（均只记录，不执行）
  assert.equal(result.run.suggestions, 2);
  assert.equal(result.run.superseded, 0);
});

test('本地向量候选：复用 retriever.recall（含归档命中），排除已删除与本批；向量不可用时关键词降级', async (t) => {
  const made = makeCurator({ plan: (n, text) => ({ noChanges: false, duplicates: [], corrections: [], associations: [{ from: [...text.matchAll(/mem-[0-9a-f]{8}/g)][0][0], to: [...text.matchAll(/mem-[0-9a-f]{8}/g)].at(-1)[0], reason: '相关' }] }) });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 5, deepConsolidationCandidateMax: 5 } });
  const archived = await addMany(store, 1, '已归档');
  await store.archiveActive(archived[0].id, 'test');
  const deleted = await addMany(store, 1, '已删除');
  await store.forget(deleted[0].id, 'test');
  const unrelated = await store.add({ content: 'αβγδε ζηθικ λμνξο πρστυφχψω', summary: 'unrelated', tags: ['unrelated'], category: 'historical.record' });
  // 先清空队列（这些是启用前的旧记忆，不是本批；批次大小 5 可一次清空）
  await deep.runConsolidation('manual');
  assert.equal((await stateOf(store)).consolidation.queue.length, 0);
  let recallCalls = 0;
  deep.retriever = {
    async recall(query, options) {
      recallCalls += 1;
      const hits = [
        { source: 'archive', id: archived[0].id, sim: 0.9 },
        { source: 'active', id: deleted[0].id, sim: 0.8 },
        { source: 'active', id: 'mem-ffffffff', sim: 0.7 },
      ];
      return { hits: hits.filter((hit) => options.accept(hit)) };
    },
  };
  await addMany(store, 2, '批次');
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, true);
  assert.equal(recallCalls, 2, '每条新增各做一次本地向量召回');
  const input = String(made.calls.at(-1).text);
  assert.ok(input.includes(archived[0].id), '合法归档命中进入候选');
  assert.equal(input.includes(deleted[0].id), false, '已删除命中不得进入候选');
  assert.equal(input.includes('mem-ffffffff'), false);
  assert.equal(input.includes(unrelated.id), false, '无关条目不进入候选');
  // 关键词降级：retriever 抛错时仍能用关键词找到相关旧记忆
  deep.retriever = { async recall() { throw new Error('vector down'); } };
  await addMany(store, 2, '批次2');
  const r2 = await deep.runConsolidation('manual');
  assert.equal(r2.ok, true);
  assert.equal(r2.run.candidates >= 1, true, '向量不可用时关键词检索提供候选');
});

test('validateConsolidationBatchPlan 与输入构造的纯函数边界', () => {
  const known = new Set(['mem-00000001', 'mem-00000002', 'mem-00000003']);
  const plan = validateConsolidationBatchPlan({
    noChanges: false,
    duplicates: [{ ids: ['mem-00000001', 'mem-00000002', 'mem-ffffffff'] }, { ids: ['mem-00000001'] }],
    corrections: [{ oldId: 'mem-00000001', newId: 'mem-00000002', reason: 'x', explicit: true }, { oldId: 'mem-00000001', newId: 'mem-00000003', reason: 'x', explicit: false }, { oldId: 'mem-00000001', newId: 'mem-ffffffff', reason: 'x', explicit: true }],
    associations: [{ from: 'mem-00000001', to: 'mem-00000001' }, { from: 'mem-00000002', to: 'mem-00000003', reason: '相关' }],
  }, known, { maxOps: 16 });
  assert.equal(plan.valid, false, '含未知 ID 的输出整体不得通过');
  assert.deepEqual(plan.duplicates, [{ ids: ['mem-00000001', 'mem-00000002'], reason: '' }]);
  assert.equal(plan.corrections.length, 1);
  assert.equal(plan.suggestions.length, 1, '非 explicit 更正记为建议');
  assert.equal(plan.errors.length, 4, '未知 ID、重复/非法 ID、单 ID 组、未知 correction 均记录错误');
  assert.deepEqual(plan.associations, [{ from: 'mem-00000002', to: 'mem-00000003', reason: '相关' }]);
  assert.equal(validateConsolidationBatchPlan({ noChanges: true }, known).associations.length, 0);
  const input = buildConsolidateBatchInput({
    batch: [{ id: 'mem-00000001', content: '正文'.repeat(3000), summary: '概述', tags: ['t'], category: 'daily.event', createdAt: '2026-12-30T10:00:00+08:00' }],
    candidates: [],
    maxBytes: 3000,
  });
  assert.ok(Buffer.byteLength(input.text, 'utf8') <= 3600, '输入受字节预算约束');
  assert.deepEqual(input.includedBatchIds, ['mem-00000001'], '实际进入输入的 ID 显式返回');
  assert.match(input.text, /## 任务/, '任务说明不得被截掉');
  assert.match(DEEP_CONSOLIDATE_BATCH_SYSTEM_PROMPT, /noChanges/);
  assert.match(DEEP_CONSOLIDATE_BATCH_SYSTEM_PROMPT, /不改写、不删除、不合并/);
});
