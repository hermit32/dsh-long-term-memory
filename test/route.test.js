import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import { CuratorService } from '../lib/curator.js';
import { DeepMemoryService } from '../lib/deepmem.js';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { fakeAgent, hitRoute, setupPlugin } from './v2-helpers.js';

const DEV_SESSION_MODEL = { provider: 'qwe', model: 'deepseek-v4.1-flash-1017' };
const DEFAULT_MODEL = { provider: 'qwe', model: 'deepseek-v4.1-flash-1214' };

function fakeStore(dir) {
  return { memoryDir: dir, journal: async () => {} };
}

async function tempMemory(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'route-test-'));
  const store = new MemoryStore({ memoryDir: dir, now: () => new Date('2026-12-18T12:00:00+08:00') });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: dir, now: () => new Date('2026-12-18T12:00:00+08:00') });
  await memoir.init();
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store, memoir };
}

test('v2.2.1：后台记忆路由不再跟随 DSH 默认模型，而是固定白名单安全默认值', async (t) => {
  const plugin = await setupPlugin(t, { context: { defaultModel: DEFAULT_MODEL } });
  // 开发会话（任意工作区）手动选择 1017，不应影响后台记忆路由
  const devSession = fakeAgent({ cwd: path.join(t.name ?? 'dev') });
  devSession.agent.model = { current: () => DEV_SESSION_MODEL };
  const state = await hitRoute(plugin.routes, 'state', {});
  assert.equal(state.status, 200);
  assert.deepEqual(state.body.memoryRoute, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'low',
    source: 'safe-default',
  }, '未配置时必须使用白名单安全默认值，而不是 DSH 默认的 qwe/1214');
});

test('DSH 默认模型变化不影响后台记忆路由（彻底隔离）', async (t) => {
  let current = DEFAULT_MODEL;
  const plugin = await setupPlugin(t, { context: { defaultModel: undefined } });
  const ctxGet = plugin.ctx.get;
  plugin.ctx.get = (name) => (name === 'agentDefaultModel' ? { currentSelection: () => current } : ctxGet(name));
  let state = await hitRoute(plugin.routes, 'state', {});
  assert.equal(state.body.memoryRoute?.provider, 'deepseek-account');
  current = { provider: 'qwe', model: 'qwen4-max' };
  state = await hitRoute(plugin.routes, 'state', {});
  assert.equal(state.body.memoryRoute?.provider, 'deepseek-account', '换默认模型不得改变记忆路由');
  assert.equal(state.body.memoryRoute?.model, 'deepseek-flash');
});

test('callLlm 每次调用都重新解析路由（不吃旧缓存）', async (t) => {
  const { dir } = await tempMemory(t);
  const seen = [];
  const llm = {
    async *stream(options) {
      seen.push(`${options.provider}/${options.model}`);
      yield { type: 'text-delta', text: 'ok' };
      yield { type: 'finish', finish: { kind: 'completed' } };
    },
  };
  let current = { provider: 'qwe', model: 'deepseek-v4.1-flash-1214' };
  const service = new CuratorService({
    store: fakeStore(dir),
    config: { curatorTimeoutMs: 5000 },
    llm,
    routeProvider: () => current,
  });
  await service.init();
  await service.callLlm('s', 't', 20, 'test');
  current = { provider: 'qwe', model: 'qwen4-max' };
  await service.callLlm('s', 't', 20, 'test');
  assert.deepEqual(seen, ['qwe/deepseek-v4.1-flash-1214', 'qwe/qwen4-max']);
});

test('routeProvider 返回空时安全跳过并给出 no-route，不静默换供应商', async (t) => {
  const { dir } = await tempMemory(t);
  const seen = [];
  const llm = { async *stream(options) { seen.push(options); yield { type: 'text-delta', text: 'x' }; } };
  const service = new CuratorService({ store: fakeStore(dir), llm, routeProvider: () => null });
  await service.init();
  const result = await service.callLlm('s', 't', 20, 'test');
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'no-route');
  assert.equal(seen.length, 0, '没有路由时不应发出任何请求');
});

test('推理强度记忆按 provider/model 隔离：1017 不支持不影响 1214', async (t) => {
  const { dir, store, memoir } = await tempMemory(t);
  const calls = [];
  let route = DEV_SESSION_MODEL;
  const curator = {
    routeProvider: () => route,
    route: DEV_SESSION_MODEL,
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ route: `${route.provider}/${route.model}`, effort: controls?.reasoningEffort });
      if (route.model === 'deepseek-v4.1-flash-1017' && controls?.reasoningEffort) {
        throw new Error('provider "qwe" model "deepseek-v4.1-flash-1017" does not support reasoning effort "low"');
      }
      return { text: JSON.stringify({ memories: [], memoir: [], links: [], invalidate: [] }) };
    },
  };
  const deep = new DeepMemoryService({
    store,
    memoir,
    curator,
    config: { deepReasoningEffort: 'low', deepTimeoutMs: 5000 },
  });
  await deep.init();
  const first = await deep._extractWithLlm({ sessionId: 's', turns: [], summary: '', active: [], memoirItems: [] });
  assert.equal(first.parsed, null);
  assert.equal(first.failure.code, 'LLM_ERROR');
  // 切到 1214：即使 1017 已被标记不支持，1214 仍要带 low
  route = DEFAULT_MODEL;
  const second = await deep._extractWithLlm({ sessionId: 's', turns: [], summary: '', active: [], memoirItems: [] });
  assert.ok(second.parsed);
  assert.equal(calls.at(-1).route, 'qwe/deepseek-v4.1-flash-1214');
  assert.equal(calls.at(-1).effort, 'low', '切换模型后必须重新发送 1214 支持的推理强度');
});

test('失败批次延期不阻塞后续自动批次：不再使用全局 failure-backoff', async (t) => {
  const { store, memoir } = await tempMemory(t);
  let calls = 0;
  const curator = {
    route: { provider: 'qwe', model: 'deepseek-v4.1-flash-1017' },
    async callLlm(system, text) {
      calls += 1;
      const batchSection = String(text).split('## 相关旧记忆候选')[0];
      if (batchSection.includes('失败批次')) throw new Error('provider down');
      return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 1 };
    },
  };
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 } });
  await deep.init();
  await store.add({ content: '失败批次 A', summary: '失败 A', category: 'identity.preference' });
  await store.add({ content: '失败批次 B', summary: '失败 B', category: 'identity.preference' });
  await store.add({ content: '正常批次 C', summary: '正常 C', category: 'identity.preference' });
  await store.add({ content: '正常批次 D', summary: '正常 D', category: 'identity.preference' });
  const failed = await deep.runConsolidation('batch');
  assert.equal(failed.ok, false);
  assert.equal(failed.requests, 2);
  const due = await deep.dueConsolidation();
  assert.equal(due.due, true, '失败批次延期后仍可处理后续队列');
  assert.notEqual(due.reason, 'failure-backoff');
  const next = await deep.runConsolidation('batch');
  assert.equal(next.ok, true);
  assert.equal(calls, 3, '第一批 2 次失败 + 第二批 1 次成功');
  const state = JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.consolidation.queue.length, 0);
  assert.equal(state.consolidation.batches.length, 1);
  assert.equal(state.consolidation.batches[0].deferred, true);
});

test('首次加载只建立整合基线，不立刻全量整合；基线后的真实新增累计到批次大小才到期', async (t) => {
  // 2.4.2 修改依据：周期整合改为按真实新增分批（默认 15），不再使用 72 小时间隔与“活跃库 createdAt”计数。
  const { store, memoir } = await tempMemory(t);
  // 历史记忆先于 2.4.2 启用（模拟升级：基线在服务 init 时建立）
  for (let index = 0; index < 20; index += 1) {
    await store.add({ content: `历史记忆 ${index}`, summary: `历史 ${index}`, category: 'daily.habit' });
  }
  const deep = new DeepMemoryService({ store, memoir, curator: { callLlm: async () => ({ text: '{"noChanges":true}' }) }, config: {} });
  await deep.init();
  const first = await deep.dueConsolidation();
  assert.equal(first.due, false);
  assert.equal(first.reason, 'below-threshold');
  assert.equal(first.pending, 0, '基线前的历史新增不计入');
  const state = JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
  assert.ok(state.consolidation.baselineAt);
  assert.equal(state.consolidation.baselineReason, 'batch-cursor');
  for (let index = 0; index < 14; index += 1) {
    await store.add({ content: `新增记忆 ${index}`, summary: `新增 ${index}`, category: 'daily.habit' });
  }
  const second = await deep.dueConsolidation();
  assert.equal(second.due, false);
  assert.equal(second.reason, 'below-threshold');
  assert.equal(second.pending, 14);
  await store.add({ content: '新增记忆 14', summary: '新增 14', category: 'daily.habit' });
  const third = await deep.dueConsolidation();
  assert.equal(third.due, true);
  assert.equal(third.pending, 15);
});

test('callLlm 区分空文本、供应商错误、超时与推理强度不支持', async (t) => {  const { dir } = await tempMemory(t);
  const cases = [
    {
      name: 'empty',
      llm: { async *stream() { yield { type: 'finish', finish: { kind: 'completed' } }; } },
      code: 'LLM_EMPTY',
    },
    {
      name: 'provider',
      llm: { async *stream() { yield { type: 'finish', finish: { kind: 'error', failure: { message: '500 upstream' } } }; } },
      code: 'LLM_PROVIDER_ERROR',
    },
    {
      name: 'effort',
      llm: { async *stream() { throw new Error('provider "x" does not support reasoning effort "low"'); } },
      code: 'LLM_EFFORT_UNSUPPORTED',
    },
  ];
  for (const item of cases) {
    const service = new CuratorService({
      store: fakeStore(dir),
      llm: item.llm,
      route: { provider: 'p', model: 'm' },
      config: { curatorTimeoutMs: 5000 },
    });
    await service.init();
    await assert.rejects(
      () => service.callLlm('s', 't', 20, 'test', { reasoningEffort: item.name === 'effort' ? 'low' : undefined }),
      (error) => error.code === item.code,
      `${item.name} 应归类为 ${item.code}`,
    );
  }
});

test('配置不完整时安全暂停，不回退默认模型', async (t) => {
  const plugin = await setupPlugin(t, {
    context: { defaultModel: DEFAULT_MODEL },
    config: { memoryModelProvider: 'deepseek-account' }, // 故意只给 provider（白名单内但不完整）
  });
  const state = await hitRoute(plugin.routes, 'state', {});
  assert.equal(state.body.memoryRoute?.provider, null, '不完整配置必须暂停，不得解析出任何供应商');
  assert.equal(state.body.memoryRoute?.source, 'blocked');
  assert.equal(state.body.memoryRoute?.reason, 'incomplete-config');
});

test('白名单渠道配置生效并标注来源；非法渠道被拒绝并暂停', async (t) => {
  const ok = await setupPlugin(t, {
    context: { defaultModel: DEFAULT_MODEL },
    config: { memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-flash', memoryReasoningEffort: 'low' },
  });
  let state = await hitRoute(ok.routes, 'state', {});
  assert.deepEqual(state.body.memoryRoute, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'low',
    source: 'config-allowed',
  });

  const bad = await setupPlugin(t, {
    context: { defaultModel: DEFAULT_MODEL },
    config: { memoryModelProvider: 'qwe', memoryModel: 'deepseek-v4.1-flash-1214' },
  });
  state = await hitRoute(bad.routes, 'state', {});
  assert.equal(state.body.memoryRoute?.source, 'blocked', '阿里云渠道不得用于记忆后台');
  assert.equal(state.body.memoryRoute?.reason, 'provider-not-allowed');
  assert.equal(state.body.memoryRoute?.provider, null);
});

test('无可用路由时实际请求计 0；批次保留并在退避时间后自动恢复', async (t) => {
  const { store, memoir } = await tempMemory(t);
  let route = null;
  let calls = 0;
  let current = Date.parse('2026-12-18T12:00:00+08:00');
  const curator = {
    routeProvider: () => route,
    async callLlm() {
      calls += 1;
      if (!route) return { skipped: true, reason: 'no-route' };
      return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 1 };
    },
  };
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationBatchSize: 1, deepConsolidationRunsPerDay: 100 }, now: () => new Date(current) });
  await deep.init();
  await store.add({ content: '用户喜欢慢的钢琴曲', summary: '喜欢慢钢琴', category: 'identity.preference' });
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_ROUTE');
  assert.equal(result.requests, 0, '路由跳过不是实际模型请求');
  let state = JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.consolidation.batches[0].autoRequests, 0);
  assert.equal(state.consolidation.batches[0].deferred, false);
  assert.ok(state.consolidation.batches[0].nextRetryAt);
  assert.notEqual((await deep.dueConsolidation()).reason, 'failure-backoff', '不再有全局退避');
  current += 6 * 60_000;
  route = DEFAULT_MODEL;
  const due = await deep.dueConsolidation();
  assert.equal(due.due, true);
  const resumed = await deep.runConsolidation('batch');
  assert.equal(resumed.ok, true);
  assert.equal(calls, 2);
  state = JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.consolidation.batches.length, 0);
});
