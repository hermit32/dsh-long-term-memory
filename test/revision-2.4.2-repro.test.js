/**
 * 2.4.2 修订轮次：五项缺陷 + D6/D7 的隔离复现测试。
 * 这些测试先写于修复前，用于确认当前候选源码确实存在对应缺陷。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService } from '../lib/deepmem.js';
import { CuratorService } from '../lib/curator.js';
import { makeTempDir } from './helpers.js';

const NOW = () => new Date('2026-12-30T12:00:00+08:00');

function makeCurator(options = {}) {
  const calls = [];
  const curator = {
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text: String(text), maxTokens, purpose, controls });
      if (options.error) throw options.error;
      if (options.stream) return options.stream(calls.length, String(text));
      return {
        text: JSON.stringify(typeof options.plan === 'function' ? options.plan(calls.length, String(text)) : (options.plan ?? { noChanges: true })),
        finishKind: options.finishKind ?? 'completed',
        requests: 1,
      };
    },
  };
  return { curator, calls };
}

async function setup(t, { curator, config = {}, retriever = null } = {}) {
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({
    memoryDir: dir,
    now: NOW,
    idFactory: () => `mem-${String(++seq).padStart(8, '0')}`,
    maxActiveMemories: 500,
    rawArchiveMaxBytes: 900000,
  });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  const deep = new DeepMemoryService({
    store,
    memoir,
    curator,
    config: { deepConsolidationRunsPerDay: 100, ...config },
    logger: { warn: () => {} },
    now: NOW,
  });
  if (retriever) deep.retriever = retriever;
  await deep.init();
  return { dir, store, memoir, deep };
}

async function add(store, content, extra = {}) {
  return store.add({
    content,
    summary: content.slice(0, 40),
    tags: ['合成'],
    category: 'daily.event',
    ...extra,
  });
}

async function addMany(store, count, prefix = '新增') {
  const out = [];
  for (let index = 0; index < count; index += 1) {
    out.push(await add(store, `${prefix}记忆 ${index}：用户在合成测试里说了第 ${index} 件事。`));
  }
  return out;
}

test('REPRO-1 输入截断：15 条长记忆的全部 ID 与任务说明必须进入输入', async (t) => {
  const made = makeCurator({ plan: { noChanges: true } });
  const { deep, store } = await setup(t, { curator: made.curator });
  const entries = [];
  for (let index = 0; index < 15; index += 1) {
    const body = `第${index}条合成长记忆。${'她在雨天听慢钢琴曲，并记得当时的灯光与窗边的水声。'.repeat(40)}`;
    entries.push(await add(store, body, { summary: `长记忆 ${index}` }));
  }
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, true);
  const input = made.calls[0].text;
  for (const entry of entries) assert.ok(input.includes(entry.id), `输入缺少本批 ID ${entry.id}`);
  assert.match(input, /## 任务/);
});

test('REPRO-2 部分写入：link 第二次失败后不得清空队列并报告成功', async (t) => {
  const entries = [];
  const made = makeCurator({
    plan: () => ({
      noChanges: false,
      duplicates: [],
      corrections: [],
      associations: [{ from: entries[0].id, to: entries[1].id, reason: '同话题' }],
    }),
  });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  entries.push(...(await addMany(store, 2)));
  const originalUpdate = store.update.bind(store);
  let failed = false;
  store.update = async (id, patch, reason) => {
    if (!failed && reason === `link:${entries[1].id}`) {
      failed = true;
      throw new Error('模拟第二次写入失败');
    }
    return originalUpdate(id, patch, reason);
  };
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, false, '真实写入失败不得报告成功');
  const state = JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
  const queued = new Set([...(state.consolidation.queue ?? []), ...(state.consolidation.batches ?? []).flatMap((item) => item.ids ?? [])]);
  assert.ok(entries.every((entry) => queued.has(entry.id)), '批次必须保留为可恢复状态');
});

test('REPRO-3 无效输出：{"bad":true} 必须判为无效并保留队列', async (t) => {
  const made = makeCurator({ plan: { bad: true } });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  await addMany(store, 2);
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, false, '无业务结构的 JSON 不得成功');
  const state = JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
  const queued = new Set([...(state.consolidation.queue ?? []), ...(state.consolidation.batches ?? []).flatMap((item) => item.ids ?? [])]);
  assert.equal(queued.size, 2, '无效输出后本批必须保留');
});

test('REPRO-4 替代方向：两条旧候选之间不得互相替代', async (t) => {
  let plan = { noChanges: true };
  const made = makeCurator({ plan: () => plan });
  let retriever = null;
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  const oldA = await add(store, '旧记忆 A：用户以前每天喝茶。', { createdAt: '2026-12-01T10:00:00+08:00' });
  const oldB = await add(store, '旧记忆 B：用户后来改喝咖啡。', { createdAt: '2026-12-02T10:00:00+08:00' });
  await deep.runConsolidation('manual');
  plan = { noChanges: true };
  const fresh = await addMany(store, 2, '新批次');
  retriever = {
    async recall(query, options) {
      return { hits: [{ source: 'active', id: oldA.id, sim: 0.99 }, { source: 'active', id: oldB.id, sim: 0.99 }].filter((hit) => options.accept(hit)) };
    },
  };
  deep.retriever = retriever;
  plan = {
    noChanges: false,
    duplicates: [],
    corrections: [{ oldId: oldA.id, newId: oldB.id, reason: '旧候选之间要求替代', explicit: true }],
    associations: [],
  };
  await deep.runConsolidation('manual');
  assert.equal((await store.get(oldA.id)).validity, 'current', '旧候选 A 不得被旧候选 B 替代');
  assert.equal((await store.get(oldB.id)).validity, 'current', '旧候选 B 不得被旧候选 A 替代');
  assert.ok(fresh.every((entry) => entry.status === 'active'));
});

test('REPRO-5 请求预算：同一批累计两次底层请求后，重启/跨日也不得自动再请求', async (t) => {
  const made = makeCurator({ finishKind: 'max-tokens', stream: () => ({ text: '{"noChanges":fal', finishKind: 'max-tokens', requests: 1 }) });
  const { deep, store, memoir, dir } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 } });
  await addMany(store, 2);
  const originalNow = Date.now;
  let fakeNow = Date.now();
  Date.now = () => fakeNow;
  try {
    const first = await deep.runConsolidation('batch');
    assert.equal(first.ok, false);
    assert.equal(made.calls.length, 2, '首次自动运行最多两次请求');
    fakeNow += 24 * 60 * 60_000;
    const deep2 = new DeepMemoryService({
      store,
      memoir,
      curator: made.curator,
      config: { deepConsolidationBatchSize: 2, deepConsolidationRunsPerDay: 100 },
      logger: { warn: () => {} },
      now: NOW,
    });
    await deep2.init();
    const due = await deep2.dueConsolidation();
    assert.equal(due.due, false, '已达到两次请求上限的批次不得在跨日后自动重试');
    if (due.due) await deep2.runConsolidation('batch');
    assert.equal(made.calls.length, 2, '重启与跨日不得重置请求预算');
  } finally {
    Date.now = originalNow;
  }
  assert.ok(dir);
});

test('REPRO-D6 真实 stream finish 形状：正文存在但 finish=max-tokens 必须判为截断', async (t) => {
  const dir = await makeTempDir(t);
  const curator = new CuratorService({
    store: { memoryDir: dir },
    llm: {
      async *stream() {
        yield { type: 'text-delta', text: '{"noChanges":true}' };
        yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
      },
    },
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    config: { curatorTimeoutMs: 5000 },
  });
  await assert.rejects(
    () => curator.callLlm('system', 'user', 100, 'repro', { singleAttempt: true, maxRequests: 1 }),
    (error) => error?.code === 'LLM_TRUNCATED' && error?.requests === 1,
    '真实 finish.reason=max-tokens 应触发 LLM_TRUNCATED',
  );
});

test('REPRO-D7 冷库只读：归档候选不得产生部分关联写入', async (t) => {
  const archived = {};
  const made = makeCurator({
    plan: () => ({
      noChanges: false,
      duplicates: [],
      corrections: [],
      associations: [{ from: fresh[0].id, to: archived.id, reason: '新旧关联' }],
    }),
  });
  let fresh = [];
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  const old = await add(store, '旧记忆：归档的慢钢琴经历。', { createdAt: '2026-12-01T10:00:00+08:00' });
  archived.id = old.id;
  await store.archiveActive(old.id, '测试归档');
  fresh = await addMany(store, 2, '新批次');
  deep.retriever = {
    async recall(query, options) {
      return { hits: [{ source: 'archive', id: old.id, sim: 0.99 }].filter((hit) => options.accept(hit)) };
    },
  };
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, true);
  const freshEntry = await store.get(fresh[0].id);
  assert.equal((freshEntry.related ?? []).includes(old.id), false, '归档只读时不得先写新条目形成半截关联');
  const archiveText = await readFile(path.join(store.memoryDir, 'archive', 'raw_memories.md'), 'utf8');
  assert.ok(archiveText.includes(old.id));
  assert.ok((result.run.skippedOps ?? 0) >= 1 || (result.run.errors ?? []).some((item) => /归档/.test(item)));
});
