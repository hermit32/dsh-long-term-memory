/**
 * v2.2：队列溢出重启恢复 + 补偿来源复核 + 删除/遗忘作用域判定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, mkdir } from 'node:fs/promises';
import { MemoryStore } from '../lib/store.js';
import { DeepMemoryService, MAX_TASKS } from '../lib/deepmem.js';
import { fixedNow, makeTempDir, sequenceIds } from './helpers.js';

function newDeep(memoryDir, overrides = {}) {
  return new DeepMemoryService({
    store: { memoryDir, journal: async () => {}, listActive: async () => [], readSummary: async () => '' },
    config: {},
    privateWorkspace: 'C:\\memory-workspace',
    ...overrides,
  });
}

test('队列溢出：写盘后重启仍可完整恢复，未完成任务不丢', async (t) => {
  const dir = await makeTempDir(t);
  const memoryDir = path.join(dir, 'memories');
  await mkdir(memoryDir, { recursive: true });
  const first = newDeep(memoryDir);
  first._writeState = async () => {};
  first._noteDiagnostic = async () => {};
  for (let i = 0; i < MAX_TASKS + 40; i += 1) {
    first.state.tasks[`t${i}`] = {
      key: `t${i}`, sessionId: `s${i % 7}`, fromTurn: 1, toTurn: 2,
      llmStatus: 'retryable', attempts: 1,
      nextRetryAt: `2026-12-18T00:${String(i % 60).padStart(2, '0')}:00.000Z`,
      updatedAt: `2026-12-18T00:${String(i % 60).padStart(2, '0')}:00.000Z`,
    };
  }
  // 一条 running：模拟进程被杀
  first.state.tasks.t0.llmStatus = 'running';
  first._tidyTasks();
  // 真正落盘一次（这里直接用真实写入）
  const realWrite = DeepMemoryService.prototype._writeState;
  await realWrite.call(first, { tasks: first.state.tasks, taskOverflow: first.state.taskOverflow });
  await first._writeChain.catch(() => {});

  const saved = JSON.parse(await readFile(path.join(memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(
    Object.keys(saved.tasks).length + saved.taskOverflow.length,
    MAX_TASKS + 40,
    '落盘后任务总数不变（队列 + 溢出）',
  );

  const second = newDeep(memoryDir);
  await second.init();
  const all = second._allTasks();
  assert.equal(all.length, MAX_TASKS + 40, '重启后任务总数不变（队列 + 溢出）');
  const running = all.filter(([, task]) => task.llmStatus === 'running');
  assert.equal(running.length, 0, 'running 任务重启后回退为 retryable');
  const interrupted = all.find(([key]) => key === 't0');
  assert.equal(interrupted[1].llmStatus, 'retryable');
  assert.equal(interrupted[1].lastError.code, 'INTERRUPTED');
});

test('补偿前来源复核：会话不存在时标记 dropped-source，不调用模型', async () => {
  let calls = 0;
  const deep = newDeep(await makeTempDir({ after() {} }), {
    sessionQuery: { listSessions: async () => [], readSession: async () => { calls += 1; return { events: [] }; } },
    curator: { callLlm: async () => { calls += 1; return { text: '{}' }; } },
  });
  deep._writeState = async () => {};
  deep._noteDiagnostic = async () => {};
  deep._currentRoute = () => ({ provider: 'deepseek-account', model: 'deepseek-flash' });
  deep.state.tasks['s1:1-2'] = {
    key: 's1:1-2', sessionId: 'session-gone', fromTurn: 1, toTurn: 2,
    llmStatus: 'retryable', attempts: 0, nextRetryAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
  };
  const result = await deep.runCompensation();
  assert.equal(result.dropped, 1);
  assert.equal(result.attempted, 0);
  assert.equal(calls, 0, '来源不可用时不得发起任何模型调用');
  const task = deep._allTasks().find(([key]) => key === 's1:1-2')[1];
  assert.equal(task.llmStatus, 'dropped-source');
  assert.equal(task.lastError.code, 'SOURCE_NOT_ALLOWED');
});

test('删除保护：同源重写被拦截，后来重新表达放行', async (t) => {
  const dir = await makeTempDir(t);
  const store = new MemoryStore({ memoryDir: path.join(dir, 'memories'), now: fixedNow(), idFactory: sequenceIds() });
  await store.init();
  const entry = await store.add({
    content: '用户决定以后不在深夜点外卖',
    summary: '深夜不点外卖',
    tags: ['约定'],
    evidence: [{ sessionId: 'session-old', turn: 5, seqStart: 40, seqEnd: 42, quote: '以后别在深夜点外卖了' }],
    observedAt: '2026-11-05T15:10:00.000Z',
  });
  await store.forget(entry.id, '用户后来反悔了');

  // 1) 同源重写：补偿任务拿旧切片重新分析，坐标相同
  const sameSource = await store.add({
    content: '用户决定以后不在深夜点外卖（补充：也不点夜宵）',
    summary: '深夜不点外卖',
    evidence: [{ sessionId: 'session-old', turn: 5, seqStart: 40, seqEnd: 42, quote: '以后别在深夜点外卖了' }],
    observedAt: '2026-11-05T15:10:00.000Z',
  }).then(() => 'added').catch((error) => error.code);
  assert.equal(sameSource, 'TOMBSTONED_SOURCE', '同源重写必须被拒绝');

  // 2) 后来重新表达：更晚的时间 + 不同回合
  const later = await store.add({
    content: '用户决定以后不在深夜点外卖',
    summary: '深夜不点外卖',
    evidence: [{ sessionId: 'session-new', turn: 12, seqStart: 300, seqEnd: 302, quote: '我还是不点外卖了' }],
    observedAt: '2026-12-01T10:00:00.000Z',
  });
  assert.ok(later.id, '更晚的重新表达应放行');
  const journal = await readFile(path.join(dir, 'memories', 'journal.jsonl'), 'utf8');
  assert.match(journal, /tombstone-superseded/, '放行必须留痕，便于审计');
});

test('遗忘保护：旧证据不能复活遗忘内容，新证据可以', async (t) => {
  const dir = await makeTempDir(t);
  const store = new MemoryStore({ memoryDir: path.join(dir, 'memories'), now: fixedNow(), idFactory: sequenceIds() });
  await store.init();
  await store._addLongTermForgotten([{ content: '用户提过前任的名字和工作单位' }], 'user-forget');

  const oldEvidence = await store.add({
    content: '用户提过前任的名字和工作单位',
    summary: '前任信息',
    evidence: [{ sessionId: 'session-old', turn: 3, seqStart: 10, seqEnd: 12, quote: '我以前那个' }],
    observedAt: '2026-11-01T00:00:00.000Z',
  }).then(() => 'added').catch((error) => error.code);
  assert.ok(['TOMBSTONED', 'TOMBSTONED_SOURCE'].includes(oldEvidence), '旧证据不得复活已遗忘内容');

  const newer = await store.add({
    content: '用户提过前任的名字和工作单位',
    summary: '前任信息',
    evidence: [{ sessionId: 'session-new', turn: 9, seqStart: 200, seqEnd: 202, quote: '我想跟你说以前那个人' }],
    observedAt: '2026-12-10T00:00:00.000Z',
  });
  assert.ok(newer.id, '用户后来主动重新表达的事实应允许入库');
});

test('检索侧禁用集包含墓碑与遗忘内容', async (t) => {
  const dir = await makeTempDir(t);
  const store = new MemoryStore({ memoryDir: path.join(dir, 'memories'), now: fixedNow(), idFactory: sequenceIds() });
  await store.init();
  const entry = await store.add({ content: '用户说过讨厌被人比较', summary: '讨厌被比较', tags: ['边界'] });
  await store.forget(entry.id, 'test');
  await store._addLongTermForgotten([{ content: '用户说过讨厌被人比较' }], 'test');
  const sketches = store.forbiddenSketches();
  assert.ok(sketches.length >= 1, '应导出禁止出现的指纹集合');
  assert.ok(sketches.every((item) => Array.isArray(item) && item.length > 0));
});
