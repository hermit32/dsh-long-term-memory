/**
 * v2.2.2 快照/增量优化模拟（离线、合成数据）。
 *
 * 场景：首次注入 → 新增记忆 → 摘要更新 → 删除记忆 → 无变化。
 * 统计 2.2.1（每次变化强制全量）与 2.2.2（按变更类型增量）两种行为的
 * 完整快照次数、增量次数与 token 估算。
 *
 * 用法：node scripts/sim-snapshot.mjs [--json]
 */
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';
import { estimateTokens } from '../lib/text.js';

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
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) };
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

export async function simulate() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-sim-'));
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const seedIds = (() => { let n = 0; return () => `mem-${String(++n).padStart(8, '0')}`; })();
  const seed = new MemoryStore({ memoryDir, idFactory: seedIds, now: () => new Date('2026-12-18T08:00:00Z') });
  await seed.init();
  for (let i = 0; i < 6; i += 1) {
    await seed.add({
      content: `合成记忆条目 ${i}：用于模拟快照与增量同步，不包含真实私人内容。`,
      summary: `合成条目 ${i}`,
      tags: ['模拟'], category: 'recent.event', importance: 1,
    });
  }

  const handlers = new Map();
  const { ctx, agents } = fakeContext(handlers);
  const config = {
    privateWorkspace: workspace,
    memoryDir,
    globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false,
    dreamingEnabled: false,
    deepEnabled: false,
    retrievalEnabled: false,
    // 生产口径的检索/同步预算
    retrievalMaxBytes: 24000,
    retrievalMaxTokens: 6000,
    fullSyncChangedEntries: 12,
  };
  await apply(ctx, config);

  const injected = [];
  const agent = {
    session: {
      id: 'session-sim-1',
      header: { id: 'session-sim-1', cwd: workspace },
      snapshotEvents: () => [],
      deriveMessages: () => injected,
    },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    modelSelection: () => ({ lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' }, pending: null }),
    inbox: { nextStep: [], replace: () => false, remove: () => {} },
    inject(message) { injected.push(message); },
  };
  agents.set(agent.session.id, agent);
  const onEvent = handlers.get('session/event');

  const steps = [];
  let lastCount = injected.length;
  const record = (label) => {
    const changed = injected.length > lastCount;
    const last = injected.at(-1);
    const text = Array.isArray(last?.content) ? last.content.map((p) => p.text ?? '').join('') : '';
    steps.push({
      label,
      injected: changed,
      form: changed ? (last?.source?.form ?? 'none') : 'none',
      bytes: changed ? Buffer.byteLength(text, 'utf8') : 0,
      tokens: changed ? estimateTokens(text) : 0,
    });
    lastCount = injected.length;
  };

  // 1) 首次注入
  onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 1 } });
  await new Promise((r) => setTimeout(r, 300));
  record('首次注入');

  // 2) 外部新增一条记忆
  await seed.add({ content: '合成新增：周末去图书馆复习。', summary: '合成新增条目', tags: ['模拟'], category: 'recent.event' });
  onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 2 } });
  await new Promise((r) => setTimeout(r, 300));
  record('新增记忆');

  // 3) 外部更新长期摘要
  await seed.writeSummary(`${await seed.readSummary()}\n- 合成摘要变更：用于验证摘要增量同步。`, { reason: 'sim' }).catch(() => null);
  onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 3 } });
  await new Promise((r) => setTimeout(r, 300));
  record('摘要更新');

  // 4) 无变化
  onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 4 } });
  await new Promise((r) => setTimeout(r, 300));
  record('无变化');

  // 5) 外部删除一条记忆
  const active = await seed.listActive();
  if (active.length > 0) await seed.forget(active[0].id, 'sim-delete').catch(() => null);
  onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 5 } });
  await new Promise((r) => setTimeout(r, 300));
  record('删除记忆');

  await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});

  const count = (form) => steps.filter((s) => s.form === form).length;
  const mutatingSteps = steps.filter((s) => s.label !== '无变化');
  // 2.2.1：除"无变化"外，每次变化都由 forceFull 触发整份快照；首轮也是快照。
  const legacySnapshots = mutatingSteps.length;
  const legacyTokens = legacySnapshots * (steps.find((s) => s.form === 'snapshot')?.tokens ?? 0);
  return {
    steps,
    current: {
      snapshots: count('snapshot'),
      updates: count('update'),
      skipped: steps.filter((s) => !s.injected).length,
      tokens: steps.reduce((sum, s) => sum + s.tokens, 0),
      bytes: steps.reduce((sum, s) => sum + s.bytes, 0),
    },
    legacy: {
      snapshots: legacySnapshots,
      updates: 0,
      skipped: 0,
      tokens: legacyTokens,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\//, '').replace(/\//g, path.sep));
if (process.argv[1]?.endsWith('sim-snapshot.mjs')) {
  const result = await simulate();
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('步骤明细：');
    for (const step of result.steps) console.log(`- ${step.label}: ${step.form} ${step.bytes}B / ${step.tokens} tokens`);
    console.log('\n2.2.1（每次变化全量）：', JSON.stringify(result.legacy));
    console.log('2.2.2（按变更增量）：', JSON.stringify(result.current));
  }
}
void isMain;
