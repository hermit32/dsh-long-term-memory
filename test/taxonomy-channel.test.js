import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setupPlugin, fakeAgent, callTool } from './v2-helpers.js';
import { CHANNEL_NOTICE } from '../lib/channel-guard.js';

const ALLOWED = { provider: 'deepseek-account', model: 'deepseek-flash' };
const DENIED = { provider: 'qwe', model: 'deepseek-v4.1-flash-1214' };

function agentWithSelection(workspace, id, selection) {
  const { agent } = fakeAgent({ cwd: workspace, id });
  agent.model = { current: () => selection };
  agent.modelSelection = () => ({ lastUsed: selection, pending: null });
  return agent;
}
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function memoryFingerprint(dir) {
  return ['raw_memories.md', 'journal.jsonl', 'state.json', 'memory_summary.md']
    .map((name) => path.join(dir, 'memories', name))
    .filter((file) => fs.existsSync(file))
    .map((file) => [path.basename(file), sha(file)]);
}

test('memory_taxonomy：授权渠道的 tree/coverage/assign/classify 可正常使用', async (t) => {
  const { workspace, tools, liveAgents } = await setupPlugin(t);
  const agent = agentWithSelection(workspace, 'taxonomy-allowed', ALLOWED);
  liveAgents.push(agent);

  const tree = await callTool(tools, 'memory_taxonomy', { action: 'tree' }, agent);
  assert.match(tree, /长期记忆分类体系/);

  const added = await callTool(tools, 'memory_add', { content: '用户喜欢浅木色和黄铜小件', summary: '手工偏好', tags: '手工' }, agent);
  const id = /mem-[0-9a-f]{8}/.exec(added)?.[0];
  assert.ok(id, added);
  const before = await callTool(tools, 'memory_taxonomy', { action: 'coverage' }, agent);
  assert.match(before, /分类覆盖/);

  const assigned = await callTool(tools, 'memory_taxonomy', { action: 'assign', id, category: 'identity.preference' }, agent);
  assert.match(assigned, /已把 .* 归入/);

  const added2 = await callTool(tools, 'memory_add', { content: '用户喜欢旧纸气味', summary: '旧纸偏好', tags: '手工' }, agent);
  const id2 = /mem-[0-9a-f]{8}/.exec(added2)?.[0];
  assert.ok(id2, added2);
  const classified = await callTool(tools, 'memory_taxonomy', { action: 'classify' }, agent);
  assert.match(classified, /自动归类 \d+ 条/);
  const after = await callTool(tools, 'memory_taxonomy', { action: 'coverage' }, agent);
  assert.match(after, /个人偏好：\d+/);
});

test('memory_taxonomy：非授权渠道 tree 可用，coverage/assign/classify 被拒且不写私人记忆', async (t) => {
  const { dir, workspace, tools, liveAgents } = await setupPlugin(t);
  const allowed = agentWithSelection(workspace, 'taxonomy-seed', ALLOWED);
  const denied = agentWithSelection(workspace, 'taxonomy-denied', DENIED);
  liveAgents.push(allowed, denied);

  const added = await callTool(tools, 'memory_add', { content: '用户喜欢浅木色和黄铜小件', summary: '手工偏好', tags: '手工' }, allowed);
  const id = /mem-[0-9a-f]{8}/.exec(added)?.[0];
  assert.ok(id, added);
  const before = memoryFingerprint(dir);

  const tree = await callTool(tools, 'memory_taxonomy', { action: 'tree' }, denied);
  assert.match(tree, /长期记忆分类体系/);
  assert.doesNotMatch(tree, /浅木色|黄铜小件/);

  for (const args of [
    { action: 'coverage' },
    { action: 'assign', id, category: 'identity.preference' },
    { action: 'classify' },
  ]) {
    const result = await callTool(tools, 'memory_taxonomy', args, denied);
    assert.equal(result, CHANNEL_NOTICE, `${args.action} 必须走渠道授权`);
  }

  assert.deepEqual(memoryFingerprint(dir), before, '被拒的 coverage/assign/classify 不得写入或改变私人记忆');
});
