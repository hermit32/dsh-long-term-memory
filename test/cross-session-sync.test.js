import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { apply } from '../lib/index.js';
import { makeTempDir } from './helpers.js';

function fakeContext() {
  const tools = new Map();
  const handlers = new Map();
  const live = [];
  const ctx = {
    logger: { warn: () => {} },
    tools: {
      register(definition, options = {}) {
        tools.set(definition.name, { definition, options });
        return () => tools.delete(definition.name);
      },
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    effect(factory) { return factory(); },
    get(name) {
      if (name === 'agents') {
        return {
          list: () => live,
          roots: () => live,
          get: (id) => live.find((item) => item.session.id === id),
        };
      }
      return undefined;
    },
  };
  return { ctx, tools, handlers, live };
}

function makeAgent(workspace, id) {
  const messages = [];
  return {
    messages,
    agent: {
      session: { id, header: { cwd: workspace }, deriveMessages: () => messages },
      model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
      modelSelection: () => ({ lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' }, pending: null }),
      inbox: { nextStep: [], replace: () => false, remove: () => {} },
      inject(message) { messages.push(message); },
    },
  };
}

test('空会话延迟注入：其他存活根会话在下一次请求前收到完整快照，后续增量同步', async (t) => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const { ctx, tools, handlers, live } = fakeContext();
  await apply(ctx, {
    privateWorkspace: workspace,
    memoryDir: path.join(dir, 'memories'),
    globalMemoryDir: path.join(dir, 'global'),
  });
  const a = makeAgent(workspace, 'session-a');
  const b = makeAgent(workspace, 'session-b');
  live.push(a.agent, b.agent);
  const call = (name, args) => tools.get(name).definition.execute(args, { agent: a.agent });

  await call('memory_add', { content: '跨会话同步事实一', summary: '跨会话一' });
  handlers.get('session/event')({ id: a.agent.session.id }, { type: 'turn/end', data: { turn: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(a.messages.length, 1);
  assert.equal(b.messages.length, 0, '空会话不接收后台记忆广播');

  // b 的下一次请求前由 pre-step 兜底；首次注入应是完整快照，而不是后台增量。
  b.messages.push({ role: 'user', content: [{ type: 'text', text: '开始对话' }] });
  const requestMessages = [...b.messages];
  const preStep = handlers.get('agent/pre-step');
  const decision = await preStep({ agent: b.agent, messages: requestMessages, turn: 1, step: 0 }, async () => ({ kind: 'enter', messages: requestMessages }));
  const initialSnapshot = decision.messages.find((message) => message?.source?.kind === 'feiyu-memory');
  assert.ok(initialSnapshot, '下一次请求前应补发完整记忆快照');
  assert.match(initialSnapshot.content[0].text, /跨会话一/);
  assert.equal(initialSnapshot.source.form, 'snapshot');
  b.messages.splice(0, b.messages.length, ...decision.messages);

  const beforeUpdate = b.messages.length;
  await call('memory_add', { content: '跨会话同步事实二', summary: '跨会话二' });
  handlers.get('session/event')({ id: a.agent.session.id }, { type: 'turn/end', data: { turn: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(b.messages.length, beforeUpdate + 1);
  assert.match(b.messages.at(-1).content[0].text, /跨会话二/);
  assert.match(b.messages.at(-1).content[0].text, /增量同步/);
  assert.equal(b.messages.at(-1).source.form, 'update');
});
