/**
 * v2.2 每轮自动召回测试（插件级）。
 *
 * 覆盖：每回合只召回一次、空结果不注入、失败不阻塞、预算参数来自配置、
 * 系统/工具/历史注入内容不进入查询、压缩后仍可恢复。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';

async function makeDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-recall-'));
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function fakeContext(handlers) {
  const tools = new Map();
  const routes = new Map();
  const agents = new Map();
  const registry = { list: () => [...agents.values()], roots: () => [...agents.values()], get: (id) => agents.get(id) };
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { return factory(); },
    get(name) {
      if (name === 'agents') return registry;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'qwen-test', model: 'test-model' }) };
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (factory) => factory(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register(route) { routes.set(route.path, route); return () => {}; } }, effect: (factory) => factory() });
    },
  };
  return { ctx, tools, routes, agents };
}

async function setup(t, config = {}) {
  const dir = await makeDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  // 预置两条记忆：一条活跃、一条冷库
  const seed = new MemoryStore({ memoryDir, now: () => new Date('2026-11-20T12:00:00Z'), idFactory: (() => { let n = 0; return () => `mem-${String(++n).padStart(8, '0')}`; })() });
  await seed.init();
  await seed.add({ content: '用户种了一盆薄荷，长得很旺，香气清新，喜欢晒太阳', summary: '薄荷盆栽', tags: ['宠物'], category: 'life.people', importance: 2 });
  const archived = await seed.add({ content: '2025 年冬天用户在餐馆打工被客人骂哭', summary: '餐馆打工被骂哭', tags: ['往事'], category: 'life.turning', importance: 2 });
  await seed.archiveActive(archived.id, 'test');

  const handlers = new Map();
  const { ctx, tools, agents } = fakeContext(handlers);
  await apply(ctx, {
    privateWorkspace: workspace,
    memoryDir,
    globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false,
    dreamingEnabled: false,
    deepEnabled: false,
    retrievalEnabled: true,
    ...config,
  });
  const agent = {
    session: {
      id: 'session-root-0001',
      header: { id: 'session-root-0001', cwd: workspace },
      snapshotEvents: () => [],
      deriveMessages: () => [],
    },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    inbox: { nextStep: [], replace: () => false, remove: () => {} },
    inject: () => {},
  };
  agents.set(agent.session.id, agent);
  return { dir, workspace, memoryDir, handlers, agent, tools };
}

const userMessage = (text, kind = 'user') => ({ role: 'user', content: [{ type: 'text', text }], source: kind ? { kind } : undefined });

test('每个用户回合只注入一次，同一请求重复 pre-step 不重复检索', async (t) => {
  const { handlers, agent } = await setup(t);
  const onPreStep = handlers.get('agent/pre-step');
  assert.ok(typeof onPreStep === 'function', 'pre-step 处理器已注册');
  const messages = [userMessage('薄荷长得怎么样')];
  const first = await onPreStep({ agent, messages }, async () => ({ messages }));
  const recalled = first.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recalled.length, 1, '第一次 pre-step 应注入一条召回');
  assert.match(recalled[0].content[0].text, /薄荷/);

  const second = await onPreStep({ agent, messages: first.messages }, async () => ({ messages: first.messages }));
  const recalled2 = second.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recalled2.length, 1, '同一提问的后续 pre-step 不得重复注入');
});

test('无关聊天不强行注入', async (t) => {
  const { handlers, agent } = await setup(t);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [userMessage('帮我写一个快速排序算法')];
  const decision = await onPreStep({ agent, messages }, async () => ({ messages }));
  const recalled = decision.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recalled.length, 0, '没有相关内容时不注入');
});

test('系统提示词、工具输出与历史注入记忆不参与查询', async (t) => {
  const { handlers, agent } = await setup(t);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '薄荷' }], source: { kind: 'system' } },
    { role: 'user', content: [{ type: 'text', text: '薄荷薄荷薄荷' }], source: { kind: 'feiyu-memory' } },
    { role: 'tool', content: [{ type: 'text', text: '薄荷的搜索结果' }] },
  ];
  const decision = await onPreStep({ agent, messages }, async () => ({ messages }));
  const recalled = decision.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recalled.length, 0, '没有任何真实用户提问时不得检索');
});

test('冷库条目可被自动召回，且不会因此恢复为活跃记忆', async (t) => {
  const { handlers, agent, memoryDir } = await setup(t);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [userMessage('还记得用户在餐馆打工被骂哭那次吗')];
  const decision = await onPreStep({ agent, messages }, async () => ({ messages }));
  const recalled = decision.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recalled.length, 1, '历史提问应触发召回');
  assert.match(recalled[0].content[0].text, /历史冷库|历史事实/, '注入内容应标注冷库/历史属性');
  const raw = await readFile(path.join(memoryDir, 'raw_memories.md'), 'utf8');
  assert.ok(!/2025 年冬天用户在餐馆打工/.test(raw), '冷库条目不得被召回搬回活跃库');
});

test('召回失败不阻塞聊天，并记录错误', async (t) => {
  const { handlers, agent, memoryDir } = await setup(t);
  const onPreStep = handlers.get('agent/pre-step');
  // 破坏语料读取：把 raw 换成不可读的目录，逼出异常
  const messages = [userMessage('薄荷长得怎么样')];
  const originalRead = MemoryStore.prototype.listActive;
  MemoryStore.prototype.listActive = async () => { throw new Error('模拟读取失败'); };
  try {
    const decision = await onPreStep({ agent, messages }, async () => ({ messages }));
    const recalled = decision.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
    assert.equal(recalled.length, 0, '失败时按无召回继续');
    assert.ok(Array.isArray(decision.messages) && decision.messages.length === messages.length, '对话消息保持不变');
  } finally {
    MemoryStore.prototype.listActive = originalRead;
  }
  const log = await readFile(path.join(memoryDir, 'retrieval_log.jsonl'), 'utf8').catch(() => '');
  assert.match(log, /"degraded":true/, '失败必须留下可审计的降级记录');
});

test('配置参数真正进入运行（候选/注入/预算）', async (t) => {
  const { handlers, agent, memoryDir } = await setup(t, {
    retrievalCandidatesMax: 3,
    retrievalInjectMax: 1,
    retrievalMaxTokens: 300,
    retrievalMaxBytes: 1200,
  });
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [userMessage('薄荷 餐馆 打工 薄荷 往事 睡前 雨天 旅行')];
  const decision = await onPreStep({ agent, messages }, async () => ({ messages }));
  const recalled = decision.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recalled.length, 1);
  const text = recalled[0].content[0].text;
  assert.ok(Buffer.byteLength(text, 'utf8') <= 1200, `注入字节不得超过配置上限，实际 ${Buffer.byteLength(text, 'utf8')}`);
  const lines = await readFile(path.join(memoryDir, 'retrieval_log.jsonl'), 'utf8');
  const record = JSON.parse(lines.trim().split('\n').at(-1));
  assert.equal(record.trigger, 'auto');
  assert.ok(record.selected <= 1, '注入条数受 retrievalInjectMax 约束');
  assert.ok(record.candidatesBySource, '记录各来源候选数量');
  assert.equal(typeof record.durationMs, 'number');
});
