import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService, MAX_COMPENSATION_ATTEMPTS } from '../lib/deepmem.js';

const ROUTE = { provider: 'qwe', model: 'deepseek-v4.1-flash-1214' };

function eventsFor(turns) {
  const events = [];
  let seq = 0;
  for (const turn of turns) {
    events.push({ seq: (seq += 1), type: 'turn/start', data: { turn: turn.turn } });
    events.push({ seq: (seq += 1), type: 'user/message', data: { turn: turn.turn, content: [{ type: 'text', text: turn.text }], source: { kind: 'user' } } });
    events.push({ seq: (seq += 1), type: 'assistant/message', data: { turn: turn.turn, message: { content: [{ type: 'text', text: '收到' }] } } });
    events.push({ seq: (seq += 1), type: 'turn/end', data: { turn: turn.turn } });
  }
  return events;
}

function llmReturning(payload) {
  return { route: ROUTE, effectiveRoute: () => ROUTE, async callLlm() { return { text: JSON.stringify(payload), route: ROUTE }; } };
}

function llmFailing(code = 'LLM_EMPTY', message = 'empty') {
  return { route: ROUTE, effectiveRoute: () => ROUTE, async callLlm() { const error = new Error(message); error.code = code; error.route = ROUTE; throw error; } };
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'comp-test-'));
  const store = new MemoryStore({ memoryDir: dir, now: () => new Date('2026-12-18T15:00:00+08:00') });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: dir, now: () => new Date('2026-12-18T15:00:00+08:00') });
  await memoir.init();
  const sessions = new Map();
  const sessionQuery = {
    async listSessions() { return [...sessions.values()].map((item) => ({ header: item.header })); },
    async readSession(id) { return sessions.get(id) ?? null; },
  };
  const deep = new DeepMemoryService({
    store,
    memoir,
    curator: options.curator ?? llmReturning({ memories: [] }),
    config: { deepTurnsPerCall: 6, deepMaxOpsPerCall: 12, ...(options.config ?? {}) },
    sessionQuery,
  });
  await deep.init();
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return { dir, store, memoir, deep, sessions, sessionQuery };
}

function addSession(sessions, id, turns) {
  const header = { id, cwd: 'C:\\memory-workspace', createdAt: 1, delegationDepth: 0 };
  const events = eventsFor(turns);
  sessions.set(id, { header, events });
  return { header, events };
}

test('模型失败→规则降级：游标推进但生成可重试任务，不标记为模型成功', async (t) => {
  const { deep, store, sessions } = await setup(t, { curator: llmFailing('LLM_TIMEOUT', 'timeout') });
  addSession(sessions, 's1', [{ turn: 1, text: '我最喜欢浅木色和黄铜小件' }]);
  const result = await deep.ingestSession({ sessionId: 's1', turns: undefined, events: sessions.get('s1').events, engine: 'llm' });
  assert.ok(result.turns >= 1);
  const tasks = Object.values(deep.state.tasks);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].llmStatus, 'retryable');
  assert.equal(tasks[0].attempts, 1);
  assert.equal(tasks[0].lastError.code, 'LLM_TIMEOUT');
  assert.ok(tasks[0].nextRetryAt);
  const entries = await store.listActive();
  assert.ok(entries.some((entry) => entry.curatorOp === 'deep-add-rule'), '规则降级条目必须带 -rule 标记');
  assert.ok(!entries.some((entry) => entry.curatorOp === 'deep-add'), '不能冒充模型成功');
});

test('补偿成功：任务标记 ok、条目只写一次、再次运行无任务', async (t) => {
  const payload = { memories: [{ op: 'add', category: 'identity.preference', content: '用户喜欢浅木色和黄铜小件（模型补全）', summary: '慢旧书', quote: '我最喜欢浅木色和黄铜小件' }], memoir: [], links: [], invalidate: [] };
  const { deep, store, sessions } = await setup(t, { curator: llmFailing('LLM_EMPTY', 'empty') });
  addSession(sessions, 's1', [{ turn: 1, text: '我最喜欢浅木色和黄铜小件' }]);
  await deep.ingestSession({ sessionId: 's1', events: sessions.get('s1').events, engine: 'llm' });
  const task = Object.values(deep.state.tasks)[0];
  task.llmStatus = 'retryable';
  task.nextRetryAt = new Date(Date.now() - 1000).toISOString();
  deep.state.tasks[task.key] = task;
  deep.curator = llmReturning(payload);
  const first = await deep.runCompensation();
  assert.equal(first.ok >= 1, true, `补偿应至少成功 1 个，实际 ${JSON.stringify(first)}`);
  const after = deep.state.tasks[task.key];
  assert.equal(after.llmStatus, 'ok');
  const active = await store.listActive();
  const modelEntries = active.filter((entry) => entry.curatorOp === 'deep-add');
  assert.equal(modelEntries.length, 1);
  assert.ok(modelEntries[0].evidence?.length === 1, '模型条目也要有证据坐标');
  const second = await deep.runCompensation();
  assert.equal(second.skipped, true);
  assert.equal((await store.listActive()).filter((entry) => entry.curatorOp === 'deep-add').length, 1);
});

test('模型成功但无新增记忆 → 记为 ok + emptyResult（区别于失败）', async (t) => {
  const { deep, sessions } = await setup(t, { curator: llmFailing('LLM_EMPTY', 'empty') });
  addSession(sessions, 's1', [{ turn: 1, text: '随便聊聊' }]);
  await deep.ingestSession({ sessionId: 's1', events: sessions.get('s1').events, engine: 'llm' });
  const task = Object.values(deep.state.tasks)[0];
  task.nextRetryAt = new Date(Date.now() - 1000).toISOString();
  deep.state.tasks[task.key] = task;
  deep.curator = llmReturning({ memories: [], memoir: [], links: [], invalidate: [] });
  await deep.runCompensation();
  const done = deep.state.tasks[task.key];
  assert.equal(done.llmStatus, 'ok');
  assert.equal(done.emptyResult, true);
  assert.equal(deep.state.diagnostics.currentError, null);
});

test('补偿失败递增退避，达到上限后暂停', async (t) => {
  const { deep, sessions } = await setup(t, { curator: llmFailing('LLM_EMPTY', 'empty') });
  addSession(sessions, 's1', [{ turn: 1, text: '第一句' }]);
  await deep.ingestSession({ sessionId: 's1', events: sessions.get('s1').events, engine: 'llm' });
  const key = Object.keys(deep.state.tasks)[0];
  for (let attempt = 1; attempt <= MAX_COMPENSATION_ATTEMPTS; attempt += 1) {
    const task = deep.state.tasks[key];
    task.nextRetryAt = new Date(Date.now() - 1000).toISOString();
    task.llmStatus = 'retryable';
    deep.state.tasks[key] = task;
    await deep.runCompensation();
  }
  const task = deep.state.tasks[key];
  assert.equal(task.llmStatus, 'paused');
  assert.ok(task.attempts >= MAX_COMPENSATION_ATTEMPTS);
  assert.equal(task.nextRetryAt, null);
});

test('重启恢复：running 任务回到 retryable', async (t) => {
  const { dir, deep } = await setup(t);
  deep.state.tasks = {
    'k': { key: 'k', sessionId: 's', fromTurn: 1, toTurn: 1, llmStatus: 'running', attempts: 2, createdAt: 'x', updatedAt: 'x' },
  };
  await deep._writeState({ tasks: deep.state.tasks });
  const revived = new DeepMemoryService({
    store: new MemoryStore({ memoryDir: dir }),
    memoir: new MemoirStore({ memoryDir: dir }),
    curator: llmReturning({ memories: [] }),
    config: {},
  });
  await revived.init();
  assert.equal(revived.state.tasks['k'].llmStatus, 'retryable');
  assert.equal(revived.state.tasks['k'].attempts, 2);
});

test('无路由时补偿跳过且不改任务状态', async (t) => {
  const noRoute = { route: null, effectiveRoute: () => null, async callLlm() { throw new Error('should not call'); } };
  const { deep, sessions } = await setup(t, { curator: noRoute });
  addSession(sessions, 's1', [{ turn: 1, text: '第一句' }]);
  await deep.ingestSession({ sessionId: 's1', events: sessions.get('s1').events, engine: 'llm' });
  const before = JSON.stringify(deep.state.tasks);
  const result = await deep.runCompensation();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'no-route');
  assert.equal(JSON.stringify(deep.state.tasks), before);
});

test('历史规则回填任务标记 legacy-rule，不进入补偿队列', async (t) => {
  const { deep, sessions } = await setup(t);
  addSession(sessions, 's1', [{ turn: 1, text: '历史对话' }]);
  await deep.ingestSession({ sessionId: 's1', events: sessions.get('s1').events, engine: 'rule' });
  const task = Object.values(deep.state.tasks)[0];
  assert.equal(task.llmStatus, 'legacy-rule');
  assert.equal(task.legacy, true);
  const due = deep._dueCompensationTasks();
  assert.equal(due.length, 0);
});

test('补偿不能复活已被遗忘的内容', async (t) => {
  const forgottenText = '周六晚上一起整理记忆库';
  const payload = { memories: [{ op: 'add', category: 'relation.mode', content: `用户说好${forgottenText}`, summary: '约定', quote: forgottenText }], memoir: [], links: [], invalidate: [] };
  const { deep, store, sessions } = await setup(t, { curator: llmFailing('LLM_EMPTY', 'empty') });
  addSession(sessions, 's1', [{ turn: 1, text: '第一句' }]);
  await deep.ingestSession({ sessionId: 's1', events: sessions.get('s1').events, engine: 'llm' });
  deep.state.longTermForgotten = undefined;
  // 伪造遗忘清单：服务读取 store.longTermForgotten()
  store.longTermForgotten = () => [{ hash: 'x', text: forgottenText }];
  const task = Object.values(deep.state.tasks)[0];
  task.nextRetryAt = new Date(Date.now() - 1000).toISOString();
  deep.state.tasks[task.key] = task;
  deep.curator = llmReturning(payload);
  await deep.runCompensation();
  const active = await store.listActive();
  assert.ok(!active.some((entry) => entry.content.includes(forgottenText)), '遗忘内容不得被补偿复活');
});

test('任务队列上限整理：未完成任务不丢，已完成的按上限清理', () => {
  const deep = new DeepMemoryService({ store: { memoryDir: os.tmpdir(), journal: async () => {} }, config: {} });
  const tasks = {};
  for (let index = 0; index < 205; index += 1) {
    tasks[`k${index}`] = { key: `k${index}`, llmStatus: index < 5 ? 'retryable' : 'ok', updatedAt: `2026-12-18T00:00:${String(index % 60).padStart(2, '0')}Z` };
  }
  deep.state.tasks = tasks;
  deep._tidyTasks();
  const all = new Map(deep._allTasks());
  const unfinished = [...all.values()].filter((task) => ['pending', 'retryable', 'running', 'paused'].includes(task.llmStatus));
  assert.ok(unfinished.length <= 200, '未完成任务不得超过 200 条上限');
  assert.ok(all.has('k0') && all.has('k4'), '待重试任务必须保留');
  assert.equal(all.size, 205, '已完成任务被清理的数量应正好等于溢出量，未完成任务一条都不能丢');
});

test('超过 200 条未完成任务：溢出不丢弃、可恢复、有诊断', async () => {
  const deep = new DeepMemoryService({ store: { memoryDir: os.tmpdir(), journal: async () => {} }, config: {} });
  deep._writeState = async () => {};
  deep._noteDiagnostic = async () => {};
  for (let index = 0; index < 260; index += 1) {
    deep.state.tasks[`u${index}`] = {
      key: `u${index}`, sessionId: `s${index}`, fromTurn: 1, toTurn: 2,
      llmStatus: index % 10 === 0 ? 'paused' : 'retryable',
      attempts: 1, nextRetryAt: `2026-12-18T00:00:${String(index % 60).padStart(2, '0')}Z`,
      updatedAt: `2026-12-18T00:00:${String(index % 60).padStart(2, '0')}Z`,
    };
  }
  deep._tidyTasks();
  const all = new Map(deep._allTasks());
  assert.equal(all.size, 260, '260 条未完成任务必须全部可恢复（队列 + 溢出）');
  assert.equal(Object.keys(deep.state.tasks).length, 200, '队列主体不超过上限');
  assert.equal(deep.state.taskOverflow.length, 60, '超出的 60 条进入持久化溢出容器');
  assert.ok(deep.state.taskOverflow.every((task) => task.overflowedAt), '溢出任务带时间戳，便于审计');
  // 溢出任务仍会被补偿调度看到（paused 不自动重试，故排除）
  const due = deep._dueCompensationTasks(Date.now() + 24 * 3600_000);
  const schedulable = [...all.values()].filter((task) => ['pending', 'retryable'].includes(task.llmStatus)).length;
  assert.equal(due.length, schedulable, '到期的可重试任务（含溢出）都参与调度');
  assert.ok(schedulable > 200, '溢出层里的可重试任务确实被纳入调度');
  // 完成后从两个容器里移除
  deep._removeTask('u0');
  assert.ok(!new Map(deep._allTasks()).has('u0'), '完成任务被彻底移除');
});
