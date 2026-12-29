import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './helpers.js';
import { CuratorService } from '../lib/curator.js';

function fakeStore(dir) {
  return { memoryDir: dir, journal: async () => {} };
}

test('callLlm 首次请求就带上调用方指定的推理强度（保留重试阶梯）', async (t) => {
  const dir = await makeTempDir(t);
  const efforts = [];
  const llm = {
    async *stream(options) {
      efforts.push(options.reasoningEffort ?? null);
      yield { type: 'text-delta', text: 'ok' };
      yield { type: 'finish', finish: { kind: 'completed' } };
    },
  };
  const service = new CuratorService({
    store: fakeStore(dir),
    config: { curatorTimeoutMs: 5000 },
    llm,
    route: { provider: 'p', model: 'm' },
  });
  await service.init();
  const result = await service.callLlm('sys', 'input', 100, 'test', { reasoningEffort: 'medium' });
  assert.equal(result.text, 'ok');
  assert.equal(efforts[0], 'medium', '第一次请求必须使用指定推理强度');
});

test('推理占满 max_tokens 导致正文为空时，按截断处理并升档重试', async (t) => {
  const dir = await makeTempDir(t);
  let call = 0;
  const llm = {
    async *stream(options) {
      call += 1;
      if (call < 3) {
        // 前两次：只有 reasoning，没有正文
        yield { type: 'reasoning-delta', text: '思考过程'.repeat(20) };
        yield { type: 'finish', finish: { kind: 'completed' } };
        return;
      }
      yield { type: 'text-delta', text: '{"ok":true}' };
      yield { type: 'finish', finish: { kind: 'completed' } };
    },
  };
  const service = new CuratorService({
    store: fakeStore(dir),
    llm,
    route: { provider: 'p', model: 'm' },
    config: { curatorTimeoutMs: 5000 },
  });
  await service.init();
  const result = await service.callLlm('s', 't', 100, 'test', { reasoningEffort: 'low' });
  assert.equal(result.text, '{"ok":true}');
  assert.equal(call, 3, '应在两次 reasoning-only 之后用更大预算拿到正文');
  assert.ok(result.usage.some((item) => item.truncated === true));
});

test('callLlm 支持按任务覆盖超时（deepTimeoutMs）', async (t) => {
  const dir = await makeTempDir(t);
  const llm = {
    async *stream(options) {
      await new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      yield { type: 'text-delta', text: 'never' };
    },
  };
  const service = new CuratorService({
    store: fakeStore(dir),
    config: { curatorTimeoutMs: 120000 },
    llm,
    route: { provider: 'p', model: 'm' },
  });
  await service.init();
  const startedAt = Date.now();
  await assert.rejects(() => service.callLlm('sys', 'input', 100, 'test', { timeoutMs: 80 }));
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 3000, `应当按 80ms 超时中断，实际 ${elapsed}ms`);
});
