import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { apply } from '../lib/index.js';
import { makeTempDir } from './helpers.js';

function fakeContext() {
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
      if (name === 'agents') return { list: () => [], roots: () => [], get: () => undefined };
      return undefined;
    },
  };
  return { ctx, tools, handlers };
}

function makeAgent(workspace) {
  let messages = [];
  const pending = [];
  const agent = {
    session: {
      id: 'session-full-12',
      header: { id: 'session-full-12', cwd: workspace },
      snapshotEvents: () => [],
      deriveMessages: () => messages,
      setMessages(next) { messages = next; },
    },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    modelSelection: () => ({ lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' }, pending: null }),
    inbox: {
      nextStep: pending,
      replace(id, message) {
        const index = pending.findIndex((item) => item.id === id);
        if (index < 0) return false;
        pending.splice(index, 1, message);
        return true;
      },
      remove(id) {
        const index = pending.findIndex((item) => item.id === id);
        if (index < 0) return false;
        pending.splice(index, 1);
        return true;
      },
    },
    inject(message) { pending.push(message); },
  };
  return { agent, pending, setMessages: (next) => agent.session.setMessages(next) };
}

function snapshotsOf(messages, compactionId) {
  return (messages ?? []).filter((message) => message?.source?.kind === 'feiyu-memory'
    && message.source.form === 'snapshot' && message.source.reason === 'post-compaction'
    && message.source.compactionId === compactionId);
}

test('连续 12 次上下文压缩恢复：每次都注入独立完整快照，含正确同步状态且不重复', async (t) => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const { ctx, tools, handlers } = fakeContext();
  await apply(ctx, {
    privateWorkspace: workspace,
    memoryDir: path.join(dir, 'memories'),
    globalMemoryDir: path.join(dir, 'global'),
    retrievalEnabled: false,
    curatorEnabled: false,
    dreamingEnabled: false,
    deepEnabled: false,
  });
  const made = makeAgent(workspace);
  const agent = made.agent;
  const call = (name, args) => tools.get(name).definition.execute(args, { agent });
  const onEvent = handlers.get('session/event');
  const onPreStep = handlers.get('agent/pre-step');
  assert.equal(typeof onEvent, 'function');
  assert.equal(typeof onPreStep, 'function');
  const ids = [];
  let snapshotTotal = 0;

  for (let index = 1; index <= 12; index += 1) {
    const added = await call('memory_add', { content: `第 ${index} 轮事实内容`, summary: `第${index}轮快照摘要`, tags: ['合成'] });
    const id = /mem-[0-9a-f]{8}/.exec(added)?.[0];
    assert.ok(id, `第 ${index} 轮应写入记忆: ${added}`);
    ids.push(id);
    const baseMessages = [
      { role: 'user', content: [{ type: 'text', text: `第 ${index} 段真实对话` }], source: { kind: 'user' } },
      { role: 'user', source: { kind: 'compaction' }, content: [{ type: 'text', text: `第 ${index} 次原生上下文压缩摘要` }] },
    ];
    made.setMessages(baseMessages);
    const compactionId = `ctx-${index}`;
    onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'compaction/end', data: { compactionId, turn: index } });

    const messagesForStep = [...baseMessages];
    const entered = await onPreStep(
      { agent, messages: messagesForStep, turn: index, step: 0 },
      async () => ({ kind: 'enter', messages: [...messagesForStep] }),
    );
    const snapshots = snapshotsOf(entered.messages, compactionId);
    assert.equal(snapshots.length, 1, `第 ${index} 次压缩应注入恰好 1 个完整快照`);
    const memoryMessages = entered.messages.filter((message) => message?.source?.kind === 'feiyu-memory');
    assert.equal(memoryMessages.length, 1, `第 ${index} 次 pre-step 不应同时追加其他记忆消息`);
    const snapshot = snapshots[0];
    assert.equal(snapshot.source.form, 'snapshot');
    assert.equal(snapshot.source.reason, 'post-compaction');
    assert.equal(snapshot.source.compactionId, compactionId);
    assert.match(snapshot.content[0].text, /长期记忆快照/, '必须是完整快照内容');
    assert.ok(snapshot.content[0].text.includes(`第${index}轮快照摘要`), `第 ${index} 次快照应包含最新记忆`);
    // 同步状态应覆盖当前所有活动条目，而不是空对象或旧快照状态。
    assert.ok(snapshot.source.sync && snapshot.source.sync.entries, '完整快照必须带同步状态');
    for (const id of ids) {
      assert.equal(typeof snapshot.source.sync.entries[id], 'string', `同步状态应包含 ${id}`);
      assert.ok(snapshot.source.sync.entries[id].length > 0);
    }

    // 同一压缩的恢复快照进入历史后，再次 pre-step 不应重复注入。
    made.setMessages(entered.messages);
    const again = await onPreStep(
      { agent, messages: entered.messages, turn: index, step: 1 },
      async () => ({ kind: 'enter', messages: [...entered.messages] }),
    );
    assert.equal(again.messages.length, entered.messages.length, `第 ${index} 次重复 pre-step 不应追加消息`);
    assert.equal(snapshotsOf(again.messages, compactionId).length, 1, `第 ${index} 次不应重复注入同一快照`);

    const allSnapshots = (again.messages ?? []).filter((message) => message?.source?.kind === 'feiyu-memory'
      && message.source.form === 'snapshot' && message.source.reason === 'post-compaction');
    // 每轮基础历史只有本次压缩摘要，因此当前决策里的压缩快照集只应包含本轮这一条。
    assert.equal(allSnapshots.filter((message) => message.source.compactionId === compactionId).length, 1);
    snapshotTotal += snapshots.length;
  }

  assert.equal(snapshotTotal, 12, '12 次独立压缩应各产生一次完整快照');
});
