/**
 * v2.3.2：首轮完整快照的行为回归（不依赖人为调用理想事件顺序）。
 * 覆盖：缺少 agent/created、已有排队快照、created/pre-step 并发、跨渠道门禁、abort。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sourceOf = (m) => m?.source?.kind;

async function setup(t, selection = { provider: 'deepseek-account', model: 'deepseek-flash' }, overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-first-turn-232-'));
  const workspace = path.join(dir, '阿澈');
  const memoryDir = path.join(dir, 'memories');
  const globalMemoryDir = path.join(dir, 'global');
  await mkdir(workspace, { recursive: true });

  let nextId = 0;
  const seed = new MemoryStore({ memoryDir, maxActiveMemories: 500, globalMemoryDir, now: () => new Date('2026-12-18T12:00:00Z'), idFactory: () => `mem-${String(++nextId).padStart(8, '0')}` });
  await seed.init();
  await seed.add({ content: '合成记忆甲：阿澈喜欢柠檬蛋糕，周末会去那家店。', summary: '柠檬蛋糕', tags: ['合成', '食物'] });
  await seed.add({ content: '合成记忆乙：阿澈整理的旧书目录里夹着许多便签。', summary: '薄荷盆栽', tags: ['合成', '宠物'] });
  await seed.close();

  const handlers = new Map();
  const tools = new Map();
  const agents = new Map();
  const effects = [];
  const registry = { list: () => [...agents.values()], roots: () => [...agents.values()], get: (id) => agents.get(id) };
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { const disposer = factory(); if (typeof disposer === 'function') effects.push(disposer); return disposer; },
    get(name) {
      if (name === 'agents') return registry;
      if (name === 'agentDefaultModel') return { currentSelection: () => selection };
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (f) => f(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register: () => () => {} }, effect: (f) => f() });
    },
  };
  await apply(ctx, {
    privateWorkspace: workspace, memoryDir, globalMemoryDir,
    curatorEnabled: false, dreamingEnabled: false, deepEnabled: false,
    retrievalEnabled: true, embeddingEnabled: false,
    ...overrides,
  });

  const history = [];
  const pending = [];
  const agent = {
    session: { id: 'synthetic-first-turn-232', header: { id: 'synthetic-first-turn-232', cwd: workspace }, snapshotEvents: () => [], deriveMessages: () => history },
    model: { current: () => selection },
    inbox: {
      nextStep: pending,
      replace(id, message) { const i = pending.findIndex((m) => m.id === id); if (i < 0) return false; pending.splice(i, 1, message); return true; },
      remove(id) { const i = pending.findIndex((m) => m.id === id); if (i < 0) return false; pending.splice(i, 1); return true; },
    },
    inject(message) { pending.push(message); },
  };
  agents.set(agent.session.id, agent);
  t.after(async () => {
    for (const dispose of effects.reverse()) {
      try { const value = dispose(); if (value && typeof value.then === 'function') await value; } catch {}
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });
  return { handlers, agent, history, pending, selection, tools, memoryDir };
}
const userMessage = (text) => ({ id: `u-${Math.random()}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
const preStep = (handlers, agent, messages, selection, signal) => handlers.get('agent/pre-step')({
  agent, messages, modelSelection: selection, signal,
}, async () => ({ kind: 'enter', messages }));

test('首轮没有 agent/created：pre-step 直接给出完整快照，且与自动召回同时存在', async (t) => {
  const { handlers, agent, history, pending, selection } = await setup(t);
  const decision = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  const snapshots = decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory');
  const recalls = decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall');
  assert.equal(snapshots.length, 1, '缺少 created 时也必须在首步有 1 份完整快照');
  assert.equal(snapshots[0].source.form, 'snapshot');
  assert.match(snapshots[0].content[0].text, /柠檬蛋糕/);
  assert.match(snapshots[0].content[0].text, /薄荷/);
  assert.equal(recalls.length, 1, '自动召回允许与完整快照同时存在');
  assert.ok(decision.messages.indexOf(snapshots[0]) < decision.messages.indexOf(recalls[0]), '快照应先于本轮自动召回进入消息序列');

  // 宿主把 decision 写入 session 后，turn/end 不应再重复排一份相同快照。
  history.push(...decision.messages);
  handlers.get('session/event')({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 1 } });
  await sleep(120);
  assert.equal(pending.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0, '不重复排队完整快照');
});

test('已由 created 排队的快照被 pre-step 消费，后续 created 不重复注入', async (t) => {
  const { handlers, agent, history, pending, selection } = await setup(t);
  await handlers.get('agent/created')({ agent, source: 'startup' });
  assert.equal(pending.filter((m) => sourceOf(m) === 'feiyu-memory').length, 1);
  const claimed = pending.splice(0);
  const decision = await preStep(handlers, agent, [...claimed, userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 1, '已有排队快照只能出现一次');
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 1);
  history.push(...decision.messages);
  await handlers.get('agent/created')({ agent, source: 'startup' });
  await sleep(80);
  assert.equal(pending.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0, '迟到的 created 不得再次排队');
});

test('created 与 pre-step 并发竞态：只交付一份完整快照', async (t) => {
  const { handlers, agent, history, pending, selection } = await setup(t);
  const created = handlers.get('agent/created')({ agent, source: 'startup' });
  const decision = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  await created;
  const snapshots = decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory');
  assert.equal(snapshots.length, 1, '并发 created/pre-step 只能有一份完整快照');
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 1);
  history.push(...decision.messages);
  await sleep(80);
  assert.equal(pending.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0, '竞态结束后 next-step 不得残留重复快照');
});

test('渠道不在白名单：兜底快照与召回均不注入', async (t) => {
  const denied = { provider: 'qwe', model: 'deepseek-v4.1-flash-1017' };
  const { handlers, agent, selection } = await setup(t, denied);
  const decision = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0, '未授权渠道不得收到完整快照');
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 0, '未授权渠道不得收到自动召回');
});

test('五阶段漏斗区分查询/候选/渲染/入队/请求消费，请求消费标记 unknown', async (t) => {
  const { handlers, agent, tools, selection } = await setup(t);
  const decision = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 1);
  const status = JSON.parse(await tools.get('memory_status').execute({}, { agent }));
  const funnel = status.retrieval?.funnel;
  assert.ok(funnel, 'memory_status 必须返回 retrieval.funnel');
  assert.equal(funnel.queries, 1);
  assert.equal(funnel.results, 1);
  assert.ok(funnel.candidates > 0);
  assert.ok(funnel.kept >= 1);
  assert.equal(funnel.rendered, 1);
  assert.equal(funnel.renderedItems, 1);
  assert.equal(funnel.queued, 1);
  assert.equal(funnel.queuedItems, 1);
  assert.equal(funnel.requestConsumed, 'unknown');
});

test('初始化读取失败：本轮安全降级并记录，下一轮恢复后重试成功', async (t) => {
  const { handlers, agent, selection, memoryDir } = await setup(t);
  const original = MemoryStore.prototype.listActive;
  MemoryStore.prototype.listActive = async () => { throw new Error('合成读取失败'); };
  let failed;
  try {
    failed = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  } finally {
    MemoryStore.prototype.listActive = original;
  }
  assert.equal(failed.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0, '失败时不得假装已注入快照');
  assert.equal(failed.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 0);
  assert.equal(failed.messages.some((m) => sourceOf(m) === 'user'), true, '聊天消息必须保留');
  const log = await (await import('node:fs/promises')).readFile(path.join(memoryDir, 'retrieval_log.jsonl'), 'utf8');
  assert.match(log, /"skippedReason":"step-sync"/, '失败原因必须写入检索日志');

  const retried = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  assert.equal(retried.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 1, '下一轮必须重新尝试并成功注入');
  assert.equal(retried.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 1);
});

test('存储读取永久挂起：有界等待后安全降级，不无限阻塞 pre-step', async (t) => {
  const { handlers, agent, selection, memoryDir } = await setup(t, { provider: 'deepseek-account', model: 'deepseek-flash' }, {
    retrievalStepSyncTimeoutMs: 200, retrievalRecallTimeoutMs: 300,
  });
  const original = MemoryStore.prototype.listActive;
  MemoryStore.prototype.listActive = () => new Promise(() => {});
  const started = Date.now();
  let decision;
  try {
    decision = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, new AbortController().signal);
  } finally {
    MemoryStore.prototype.listActive = original;
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `有界降级应在 2s 内返回，实际 ${elapsed}ms`);
  assert.equal(decision.messages.some((m) => sourceOf(m) === 'user'), true, '聊天消息仍应继续');
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0);
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 0);
  const log = await (await import('node:fs/promises')).readFile(path.join(memoryDir, 'retrieval_log.jsonl'), 'utf8');
  assert.match(log, /step-timeout|step-sync/);
});

test('请求已 abort：pre-step 不追加过期快照或召回', async (t) => {
  const { handlers, agent, selection } = await setup(t);
  const controller = new AbortController();
  controller.abort();
  const decision = await preStep(handlers, agent, [userMessage('还记得柠檬蛋糕吗')], selection, controller.signal);
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0);
  assert.equal(decision.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 0);
});
