import test from 'node:test';
import assert from 'node:assert/strict';
import { callTool, fakeAgent, setupPlugin, hitRoute, waitFor } from './v2-helpers.js';

function eventsForConversation(texts) {
  const events = [];
  let seq = 0;
  texts.forEach((text, index) => {
    const turn = index + 1;
    events.push({ type: 'turn/start', seq: (seq += 1), data: { turn } });
    events.push({ type: 'user/message', seq: (seq += 1), data: { turn, content: [{ type: 'text', text }] } });
    events.push({ type: 'assistant/message', seq: (seq += 1), data: { turn, message: { content: [{ type: 'text', text: '记住了。' }] } } });
    events.push({ type: 'turn/end', seq: (seq += 1), data: { turn, reason: { kind: 'completed' } } });
  });
  return events;
}

test('v2.1 工具：分类体系可查看、指定与自动归类', async (t) => {
  const { tools, workspace } = await setupPlugin(t);
  const { agent } = fakeAgent({ cwd: workspace });
  const tree = await callTool(tools, 'memory_taxonomy', {}, agent);
  assert.match(tree, /核心人格与身份/);
  assert.match(tree, /relation\.boundary/);

  await callTool(tools, 'memory_add', { content: '用户喜欢浅木色、黄铜小件和旧纸气味', summary: '木工偏好' }, agent);
  const before = await callTool(tools, 'memory_taxonomy', { action: 'coverage' }, agent);
  assert.match(before, /分类覆盖/);

  const classified = await callTool(tools, 'memory_taxonomy', { action: 'classify' }, agent);
  assert.match(classified, /identity\.preference/);
  assert.match(classified, /个人偏好/);
  const after = await callTool(tools, 'memory_taxonomy', { action: 'coverage' }, agent);
  assert.match(after, /个人偏好：1/);
});

test('v2.1 工具：共同回忆录写入与读取', async (t) => {
  const { tools, workspace } = await setupPlugin(t);
  const { agent } = fakeAgent({ cwd: workspace });
  const added = await callTool(tools, 'memory_memoir', {
    action: 'add',
    title: '第一次一起修补旧词典',
    course: '一起听了好几遍',
    affect: 4,
  }, agent);
  assert.match(added, /已写入共同回忆 mm-/);
  const list = await callTool(tools, 'memory_memoir', {}, agent);
  assert.match(list, /第一次一起修补旧词典/);
  const duplicate = await callTool(tools, 'memory_memoir', { action: 'add', title: '第一次一起修补旧词典', course: '一起听了好几遍' }, agent);
  assert.match(duplicate, /已存在相同回忆/);
});

test('v2.1 工具：生命周期合并、失效与替代', async (t) => {
  const { tools, workspace } = await setupPlugin(t);
  const { agent } = fakeAgent({ cwd: workspace });
  await callTool(tools, 'memory_add', { content: '用户喜欢浅木色和黄铜小件', summary: '喜欢浅木色和黄铜', tags: '手工' }, agent);
  await callTool(tools, 'memory_add', { content: '用户挑木料看旧木纹', summary: '按木纹挑木料', tags: '手工' }, agent);
  const found = await callTool(tools, 'memory_search', { tags: '手工' }, agent);
  const ids = [...found.matchAll(/mem-[0-9a-f]{8}/g)].map((match) => match[0]).slice(0, 2);
  assert.equal(ids.length, 2, `应能搜到两条记忆：${found}`);

  const merged = await callTool(tools, 'memory_lifecycle', { action: 'merge', ids: ids.join(',') }, agent);
  assert.match(merged, /已合并/);
  const match = /已合并 (mem-[0-9a-f]{8}), (mem-[0-9a-f]{8}) → (mem-[0-9a-f]{8})/.exec(merged);
  assert.ok(match, '合并输出应包含来源与目标 ID');

  const superseded = await callTool(tools, 'memory_lifecycle', { action: 'invalidate', id: match[1], reason: '测试失效' }, agent);
  assert.match(String(superseded), /标记为失效|已经是失效状态/);
});

test('v2.1 工具：深度记忆状态与被隔离的其他工作区', async (t) => {
  const { tools, workspace, dir } = await setupPlugin(t);
  const { agent } = fakeAgent({ cwd: workspace });
  const status = await callTool(tools, 'memory_deep', {}, agent);
  assert.match(status, /深度记忆状态/);
  assert.match(status, /共同回忆录/);

  const outside = fakeAgent({ cwd: `${dir}/其他工作区`, id: 'session-out' });
  await assert.rejects(() => callTool(tools, 'memory_deep', {}, outside.agent), /只在私人工作区可用/);
});

test('v2.1：pre-step 按当前对话注入相关记忆，并保持幂等', async (t) => {
  const { tools, handlers, workspace } = await setupPlugin(t);
  const { agent, messages } = fakeAgent({ cwd: workspace });
  await callTool(tools, 'memory_add', { content: '用户决定搬去海边小镇，跟师傅学旧书修复', summary: '学旧书修复', tags: '手工' }, agent);
  await callTool(tools, 'memory_add', { content: '用户阳台的薄荷长得很快', summary: '阳台薄荷', tags: '植物' }, agent);
  messages.push({ role: 'user', content: [{ type: 'text', text: '旧书修复该怎么安排工序？' }] });

  const preStep = handlers.get('agent/pre-step');
  assert.equal(typeof preStep, 'function');
  const next = async () => ({ kind: 'enter', messages: [...messages] });
  const decision = await preStep({ agent, messages }, next);
  const recall = decision.messages.find((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.ok(recall, '应追加一条相关记忆召回消息');
  assert.match(recall.content[0].text, /相关记忆/);
  assert.match(recall.content[0].text, /旧书/);
  assert.doesNotMatch(recall.content[0].text, /薄荷/);

  // 同一轮内容不变时不重复注入。
  const nextAgain = async () => ({ kind: 'enter', messages: [...decision.messages] });
  const again = await preStep({ agent, messages: decision.messages }, nextAgain);
  const recalls = again.messages.filter((message) => message?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recalls.length, 1);
});

test('v2.1：/state 暴露深度记忆、回忆录与分类覆盖', async (t) => {
  const { routes, workspace } = await setupPlugin(t);
  void workspace;
  const state = await hitRoute(routes, 'state', {});
  assert.equal(state.status, 200);
  assert.ok(state.body.deep);
  assert.equal(state.body.deep.enabled, true);
  assert.ok(state.body.memoir);
  assert.equal(typeof state.body.memoir.active, 'number');
  assert.ok(state.body.taxonomy);
  assert.ok(state.body.retrieval);
  assert.equal(state.body.retrieval.enabled, true);
});
