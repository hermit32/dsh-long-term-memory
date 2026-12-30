/**
 * 2.4.2 最终收尾回归：本轮两个隐患 + _failBatchRecord 持久化失败。
 * 全部使用合成数据与隔离临时目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, appendFile } from 'node:fs/promises';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService } from '../lib/deepmem.js';
import { makeTempDir } from './helpers.js';
import { fakeAgent, setupPlugin, callTool, waitFor, sleep } from './v2-helpers.js';

const NOW = () => new Date('2026-12-30T12:00:00+08:00');

function makeCurator(options = {}) {
  const calls = [];
  const curator = {
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text, maxTokens, purpose, controls });
      if (options.error) throw options.error;
      if (options.respond) return options.respond(calls.length, String(text));
      return {
        text: JSON.stringify(typeof options.plan === 'function' ? options.plan(calls.length, String(text)) : (options.plan ?? { noChanges: true })),
        finishKind: 'completed',
        requests: 1,
      };
    },
  };
  return { curator, calls };
}

async function setup(t, { curator, config = {} } = {}) {
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({ memoryDir: dir, now: NOW, idFactory: () => `mem-${String(++seq).padStart(8, '0')}` });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: path.join(dir, 'memoir'), now: NOW });
  await memoir.init();
  const deep = new DeepMemoryService({ store, memoir, curator, config: { deepConsolidationRunsPerDay: 100, ...config }, logger: { warn: () => {} }, now: NOW });
  await deep.init();
  return { dir, store, memoir, deep, journal: path.join(dir, 'journal.jsonl') };
}

async function addMany(store, count, prefix = '新增') {
  const out = [];
  for (let index = 0; index < count; index += 1) {
    out.push(await store.add({ content: `${prefix}记忆 ${index}：用户在合成测试里说了第 ${index} 件事。`, summary: `${prefix} ${index}`, tags: ['合成'], category: 'daily.event' }));
  }
  return out;
}

async function stateOf(store) {
  return JSON.parse(await readFile(path.join(store.memoryDir, 'deepmem.json'), 'utf8'));
}

/* --------------------------- 隐患二：journal 尾行与 UTF-8 --------------------------- */

for (const mode of ['ascii', 'multibyte']) {
  test(`journal ${mode}：合法 add 分两次写入，中间同步，补齐后只入队一次`, async (t) => {
    const made = makeCurator();
    const { deep, store, journal } = await setup(t, { curator: made.curator });
    await deep.status(); // 消费 init 基线事件，取得真实当前偏移
    const before = Number((await stateOf(store)).consolidation.addCursor.offset);
    const id = mode === 'ascii' ? 'mem-0000a001' : 'mem-0000a002';
    const record = JSON.stringify({
      ts: '2026-12-30T04:00:00.000Z',
      op: 'add',
      id,
      tagCount: 1,
      bytes: 3,
      sourceType: 'manual',
      note: mode === 'ascii' ? 'split-tail' : '中文尾行边界',
    });
    const buffer = Buffer.from(`${record}\n`, 'utf8');
    let cut = Math.floor(buffer.length / 2);
    if (mode === 'multibyte') cut = buffer.indexOf(Buffer.from('中', 'utf8')) + 1; // 截在“中”的 UTF-8 字节中间
    assert.ok(cut > 0 && cut < buffer.length);
    await appendFile(journal, buffer.subarray(0, cut));
    // 中间进行状态读取（会同步队列）与显式队列检查
    await deep.status();
    await deep.dueConsolidation();
    let state = await stateOf(store);
    assert.equal(state.consolidation.queue.includes(id), false, '不完整尾行不得入队');
    assert.equal(Number(state.consolidation.addCursor.offset), before, '不完整尾行不得推进字节偏移');
    await appendFile(journal, buffer.subarray(cut));
    await deep.status();
    state = await stateOf(store);
    assert.equal(state.consolidation.queue.filter((item) => item === id).length, 1, '补齐后只入队一次');
    assert.equal(Number(state.consolidation.addCursor.offset), before + buffer.length, '完整记录后才推进到真实字节末尾');
    await deep.status();
    await deep.dueConsolidation();
    state = await stateOf(store);
    assert.equal(state.consolidation.queue.filter((item) => item === id).length, 1, '重复同步不重复入队');
  });
}

test('journal 换行边界：完整行后的不完整尾行保留；已结束的损坏行消费并跳过', async (t) => {
  const made = makeCurator();
  const { deep, store, journal } = await setup(t, { curator: made.curator });
  await deep.status(); // 消费 init 基线事件，取得真实当前偏移
  const before = Number((await stateOf(store)).consolidation.addCursor.offset);
  const id1 = 'mem-0000b001';
  const id2 = 'mem-0000b002';
  const line1 = `${JSON.stringify({ ts: '2026-12-30T04:00:01.000Z', op: 'add', id: id1, sourceType: 'manual' })}\n`;
  const corrupt = '{"op":"add",broken}\n';
  const tail = JSON.stringify({ ts: '2026-12-30T04:00:02.000Z', op: 'add', id: id2, sourceType: 'manual' });
  const firstBytes = Buffer.byteLength(line1 + corrupt, 'utf8');
  await appendFile(journal, `${line1}${corrupt}${tail.slice(0, 12)}`, 'utf8');
  await deep.status();
  let state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, [id1], '完整行入队，损坏的已结束行跳过，尾行不消费');
  assert.equal(Number(state.consolidation.addCursor.offset), before + firstBytes);
  await appendFile(journal, tail.slice(12), 'utf8');
  await deep.status();
  state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, [id1, id2], '尾行补齐为完整 JSON 后入队');
  assert.equal(Number(state.consolidation.addCursor.offset), before + firstBytes + Buffer.byteLength(tail, 'utf8'));
  await deep.status();
  state = await stateOf(store);
  assert.deepEqual(state.consolidation.queue, [id1, id2], '再次同步不重复入队');
});

/* --------------------------- 隐患一：持续本地写入失败 --------------------------- */

test('插件调度循环：持续本地写入失败保留计划、不重复请求模型，后续批次正常执行', { timeout: 60_000 }, async (t) => {
  let modelCalls = 0;
  let aModelCalls = 0;
  let bModelCalls = 0;
  const debugCalls = [];
  const idsA = [];
  const idsB = [];
  const realSetTimeout = globalThis.setTimeout;
  const realLink = MemoryStore.prototype.link;
  let failLink = true;
  const linkCalls = [];
  MemoryStore.prototype.link = async function linkWithFault(from, to) {
    linkCalls.push([from, to]);
    if (failLink) throw new Error('模拟本地关联写入失败');
    return realLink.call(this, from, to);
  };
  t.after(() => { MemoryStore.prototype.link = realLink; });
  // 启动时的深度检查延迟为 90 秒；测试中只加速这一档，不改业务代码。
  globalThis.setTimeout = function fastStartupDelay(fn, ms, ...args) {
    return realSetTimeout(fn, ms === 90_000 ? 50 : ms, ...args);
  };
  let plugin;
  try {
    plugin = await setupPlugin(t, {
      context: {
        defaultModel: { provider: 'deepseek-account', model: 'deepseek-flash' },
        llm: {
          async *stream(request) {
            modelCalls += 1;
            const text = String(request?.messages?.[0]?.content?.[0]?.text ?? '');
            debugCalls.push(text.slice(0, 220));
            const batchSection = text.split('## 相关旧记忆候选')[0];
            if (batchSection.includes('本地失败批次 A')) {
              aModelCalls += 1;
              yield { type: 'text-delta', text: JSON.stringify({ noChanges: false, duplicates: [], corrections: [], associations: [{ from: idsA[0], to: idsA[1], reason: '合成关联' }] }) };
            } else {
              bModelCalls += 1;
              yield { type: 'text-delta', text: JSON.stringify({ noChanges: true }) };
            }
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        },
      },
      config: {
        curatorEnabled: false,
        longTermMode: 'off',
        autoSummary: false,
        dreamingEnabled: false,
        embeddingEnabled: false,
        retrievalEnabled: false,
        deepIncrementalEnabled: false,
        deepEnabled: true,
        deepConsolidationRunsPerDay: 100,
        deepConsolidationBatchSize: 2,
        deepConsolidationCandidateMax: 1,
      },
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  await sleep(500); // 让 90 秒启动检查以 50ms 完成并记录 deepLastCheck
  const { workspace, tools, handlers, liveAgents, dir } = plugin;
  const agent = fakeAgent({ cwd: workspace, id: 'session-scheduler' }).agent;
  liveAgents.push(agent);
  for (let index = 0; index < 4; index += 1) {
    const batch = index < 2 ? 'A' : 'B';
    const result = await callTool(tools, 'memory_add', {
      content: `本地失败批次 ${batch}${index}：合成数据，用于调度验收。`,
      summary: `${batch}${index}`,
    }, agent);
    const id = /mem-[0-9a-f]{8}/.exec(String(result))?.[0];
    assert.ok(id, result);
    (batch === 'A' ? idsA : idsB).push(id);
  }
  const stateFile = path.join(dir, 'memories', 'deepmem.json');
  const readState = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  // 时钟视窗：使本轮 turn/end 调度越过 60 秒检查间隔与失败重试时间。
  const RealDate = Date;
  let offset = 61_000;
  class ShiftedDate extends RealDate {
    constructor(...args) { super(...(args.length === 0 ? [RealDate.now() + offset] : args)); }
    static now() { return RealDate.now() + offset; }
  }
  globalThis.Date = ShiftedDate;
  t.after(() => { globalThis.Date = RealDate; });
  const trigger = () => handlers.get('session/event')(agent.session, { type: 'turn/end' });

  trigger();
  const first = await waitFor(async () => {
    try {
      const state = await readState();
      const record = state.consolidation?.batches?.[0];
      return record?.phase === 'apply' && record?.lastError?.code === 'LOCAL_WRITE_FAILED' ? record : null;
    } catch { return null; }
  }, 10_000);
  assert.ok(first, '第一批应因本地关联写入失败保留在 apply 阶段');
  assert.equal(aModelCalls, 1, `失败批次只调用一次模型：${JSON.stringify(debugCalls)}`);
  assert.deepEqual(first.ids, idsA, '失败批次保留原始 ID 与计划');
  assert.equal(first.plan.associations.length, 1, '已验证计划已持久化');
  const firstRetryAt = first.nextRetryAt;

  // 超过重试时间后重新调度：第一批再次本地失败；第二批必须已经被执行（修复后的调度循环会在同一轮继续）。
  offset += 61_000;
  trigger();
  const second = await waitFor(async () => {
    try {
      const current = await readState();
      const record = current.consolidation?.batches?.[0];
      return current.consolidation.queue.length === 0 && current.consolidation.batches.length === 1
        && record?.nextRetryAt && record.nextRetryAt !== firstRetryAt ? current : null;
    } catch { return null; }
  }, 10_000);
  assert.ok(second, '后续正常批次应在失败批次持续失败时仍被执行');
  assert.equal(bModelCalls, 1, '第二批恰好调用一次模型；失败批次的本地重试不得重复请求模型');
  assert.equal(aModelCalls, 1, '失败批次的本地重试没有重复请求模型');
  assert.equal(modelCalls, 2);
  assert.ok(linkCalls.length >= 2, '失败批次按退避重试了本地写入');
  let state = await readState();
  assert.deepEqual(state.consolidation.batches[0].ids, idsA, '失败批次及其计划仍然保留');
  assert.equal(state.consolidation.batches[0].autoRequests, 1, '本地重试不增加（也不重置）模型请求预算');

  // 本地写入恢复后自动补齐，仍不请求模型。
  failLink = false;
  offset += 61_000;
  trigger();
  const recovered = await waitFor(async () => {
    try { return (await readState()).consolidation.batches.length === 0 ? true : null; } catch { return null; }
  }, 10_000);
  assert.ok(recovered, '本地写入恢复后失败批次应自动完成');
  assert.equal(modelCalls, 2, '本地恢复不得重复请求模型');
  assert.equal(aModelCalls, 1);
  assert.equal(bModelCalls, 1);
  assert.ok(linkCalls.length >= 3, '恢复后完成本地关联写入');
});

test('本地写入失败让位闸门：状态未成功持久化或系统性写错误时不标记 safeToContinue', async (t) => {
  for (const mode of ['local-ok', 'state-failed', 'systemic-enospc']) {
    await t.test(mode, async (st) => {
      const entries = [];
      const curator = {
        route: { provider: 'deepseek-account', model: 'deepseek-flash' },
        async callLlm() {
          return {
            text: JSON.stringify({ noChanges: false, duplicates: [], corrections: [], associations: [{ from: entries[0].id, to: entries[1].id, reason: '同话题' }] }),
            finishKind: 'completed', requests: 1,
          };
        },
      };
      const { deep, store } = await setup(st, { curator, config: { deepConsolidationBatchSize: 2 } });
      entries.push(...await addMany(store, 2));
      store.link = async () => {
        if (mode === 'systemic-enospc') throw Object.assign(new Error('磁盘空间不足'), { code: 'ENOSPC' });
        throw new Error('模拟本地关联写入失败');
      };
      if (mode === 'state-failed') {
        const originalWrite = deep._writeState.bind(deep);
        deep._writeState = async (patch, options) => {
          if (options?.strict && patch.consolidation?.batches?.[0]?.lastError?.code === 'LOCAL_WRITE_FAILED') {
            throw new Error('模拟失败状态落盘失败');
          }
          return originalWrite(patch, options);
        };
      }
      const result = await deep.runConsolidation('batch');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'LOCAL_WRITE_FAILED');
      const state = await stateOf(store);
      assert.equal(state.consolidation.batches.length, 1, '批次记录保留');
      assert.equal(state.consolidation.batches[0].phase, 'apply', '已验证计划仍在 apply 阶段');
      assert.ok(state.consolidation.batches[0].plan, '计划未丢失');
      if (mode === 'local-ok') {
        assert.equal(result.planSaved, true);
        assert.equal(result.planPersisted, true);
        assert.equal(result.safeToContinue, true, '局部写入失败且状态已安全落盘时才允许让位');
      } else {
        assert.equal(result.safeToContinue, false, '系统性错误或状态持久化失败不得让位');
      }
      if (mode === 'state-failed') {
        assert.equal(result.planSaved, false);
        assert.equal(result.planPersisted, false);
      }
      if (mode === 'systemic-enospc') {
        assert.equal(result.planSaved, true);
        assert.equal(result.planPersisted, true);
        assert.equal(result.safeToContinue, false);
      }
    });
  }
});

/* --------------------------- _failBatchRecord 持久化失败 --------------------------- */

test('_failBatchRecord 失败状态落盘失败：不报告成功、不重复自动请求、保留批次供手动重试', async (t) => {
  const made = makeCurator({ respond: () => ({ text: '不是 JSON', finishKind: 'completed', requests: 1 }) });
  const { deep, store } = await setup(t, { curator: made.curator, config: { deepConsolidationBatchSize: 2 } });
  await addMany(store, 2);
  const originalWrite = deep._writeState.bind(deep);
  let failedOnce = false;
  deep._writeState = async (patch, options) => {
    if (!failedOnce && options?.strict && patch.consolidation?.batches?.[0]?.deferred === true) {
      failedOnce = true;
      throw new Error('模拟失败状态落盘失败');
    }
    return originalWrite(patch, options);
  };
  const first = await deep.runConsolidation('batch');
  assert.equal(first.ok, false, '失败状态落盘失败不得报告成功');
  assert.equal(first.code, 'JSON_PARSE_FAILED');
  assert.equal(first.requests, 2);
  assert.equal(made.calls.length, 2, '同一批最多两次自动请求');
  let state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 1, '批次记录仍在');
  assert.equal(state.consolidation.batches[0].autoRequests, 2, '已消耗的请求预算没有丢失');
  const due = await deep.dueConsolidation();
  assert.equal(due.due, false, '自动额度已满，不因状态落盘失败再次自动请求');
  assert.equal(made.calls.length, 2, '没有重复请求模型');
  // 手动重试仍可处理并结束批次
  made.curator.callLlm = async () => {
    made.calls.push({ purpose: 'manual' });
    return { text: JSON.stringify({ noChanges: true }), finishKind: 'completed', requests: 1 };
  };
  const manual = await deep.runConsolidation('manual');
  assert.equal(manual.ok, true);
  assert.equal(made.calls.length, 3);
  state = await stateOf(store);
  assert.equal(state.consolidation.batches.length, 0);
});
