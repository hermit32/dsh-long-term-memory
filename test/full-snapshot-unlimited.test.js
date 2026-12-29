import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { apply } from '../lib/index.js';
import { makeTempDir } from './helpers.js';

function fakeContext(agent) {
  const tools = new Map();
  const handlers = new Map();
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
      if (name === 'agents') return { list: () => [], roots: () => [agent], get: () => agent };
      return undefined;
    },
  };
  return { ctx, tools, handlers };
}

function makeAgent(workspace) {
  const messages = [];
  return {
    messages,
    agent: {
      session: { id: 'session-full', header: { cwd: workspace }, deriveMessages: () => messages },
      model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
      inject(message) { messages.push(message); },
    },
  };
}

test('增量同步不设累计次数上限，超过旧 8 次后仍按变更继续同步', async (t) => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const made = makeAgent(workspace);
  const { ctx, tools, handlers } = fakeContext(made.agent);
  await apply(ctx, {
    privateWorkspace: workspace,
    memoryDir: path.join(dir, 'memories'),
    globalMemoryDir: path.join(dir, 'global'),
    fullSyncChangedEntries: 1,
  });
  const call = (name, args) => tools.get(name).definition.execute(args, { agent: made.agent });
  await call('memory_add', { content: '完整快照初始事实', summary: '初始' });
  await handlers.get('agent/created')({ agent: made.agent });
  assert.equal(made.messages.length, 1);

  for (let index = 1; index <= 12; index += 1) {
    await call('memory_add', { content: `完整快照事实 ${index}A`, summary: `快照 ${index}A` });
    await call('memory_add', { content: `完整快照事实 ${index}B`, summary: `快照 ${index}B` });
    handlers.get('session/event')({ id: made.agent.session.id }, { type: 'turn/end', data: { turn: index } });
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  assert.equal(made.messages.length, 13, '12 次变化都完成同步，没有累计次数上限');
  assert.equal(made.messages[0].source.form, 'snapshot');
  const updates = made.messages.slice(1).filter((message) => message?.source?.kind === 'feiyu-memory' && message.source.form === 'update');
  assert.equal(updates.length, 12, '首轮之后按增量同步，不再依赖累计快照次数');
  assert.equal(made.messages.at(-1).source.form, 'update');
  assert.match(made.messages.at(-1).content[0].text, /增量同步/);
  assert.match(made.messages.at(-1).content[0].text, /快照 12B/);
});
