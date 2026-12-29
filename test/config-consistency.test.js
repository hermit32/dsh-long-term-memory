import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/config.js';
import { Config, VOLATILE_KEYS } from '../lib/index.js';

const root = path.resolve(import.meta.dirname, '..');
const CORE_KEYS = new Set(['privateWorkspace', 'memoryDir', 'globalMemoryDir']);

async function readSchemaKeys() {
  const text = await readFile(path.join(root, 'lib/index.js'), 'utf8');
  const start = text.indexOf('export const Config');
  const end = text.indexOf('});', start);
  const keys = [];
  const volatile = [];
  for (const line of text.slice(start, end).split('\n')) {
    const match = /^\s{2}([A-Za-z0-9_]+):\s*z\./.exec(line);
    if (!match) continue;
    keys.push(match[1]);
    if (line.includes('.volatile()')) volatile.push(match[1]);
  }
  return { keys, volatile };
}

async function readIntLists() {
  const text = await readFile(path.join(root, 'lib/config.js'), 'utf8');
  const grab = (name) => {
    const start = text.indexOf(`const ${name} = [`);
    const end = text.indexOf('];', start);
    return [...text.slice(start, end).matchAll(/'([A-Za-z0-9_]+)'/g)].map((match) => match[1]);
  };
  return { positive: grab('POSITIVE_INT_KEYS'), nonNegative: grab('NON_NEGATIVE_INT_KEYS') };
}

test('每个 volatile 配置项都在 VOLATILE_KEYS 中（防止 Ref 未解引用导致启动失败）', async () => {
  const { volatile } = await readSchemaKeys();
  assert.ok(volatile.length > 20, 'volatile 配置项数量异常');
  const missing = volatile.filter((key) => !VOLATILE_KEYS.includes(key));
  assert.deepEqual(missing, [], `以下 volatile 键没有加入 VOLATILE_KEYS：${missing.join(', ')}`);
  const unknown = VOLATILE_KEYS.filter((key) => !volatile.includes(key));
  assert.deepEqual(unknown, [], `VOLATILE_KEYS 里有 schema 不存在的键：${unknown.join(', ')}`);
});

test('schema、默认值与整型校验表保持一致', async () => {
  const { keys } = await readSchemaKeys();
  const defaults = Object.keys(DEFAULT_CONFIG);
  assert.deepEqual(
    keys.filter((key) => !CORE_KEYS.has(key) && !defaults.includes(key)),
    [],
    'schema 有键但没有默认值',
  );
  assert.deepEqual(
    defaults.filter((key) => !keys.includes(key)),
    [],
    'DEFAULT_CONFIG 有键但没有进 schema',
  );
  const { positive, nonNegative } = await readIntLists();
  assert.deepEqual(positive.filter((key) => !defaults.includes(key)), [], '整型校验表引用了不存在的默认值');
  assert.deepEqual(nonNegative.filter((key) => !defaults.includes(key)), [], '非负整型校验表引用了不存在的默认值');
  assert.deepEqual(positive.filter((key) => nonNegative.includes(key)), [], '同一个键同时出现在两个校验表里');
});

test('每个配置项的默认值都能通过 normalizeConfig 校验', () => {
  const config = normalizeConfig({
    ...DEFAULT_CONFIG,
    privateWorkspace: path.resolve('memory-workspace'),
    memoryDir: path.resolve('memory-workspace/.dsh/memories-feiyu'),
  });
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    assert.ok(Object.prototype.hasOwnProperty.call(config, key), `normalizeConfig 丢了 ${key}`);
  }
  assert.equal(config.deepMaxOutputTokensCap, DEFAULT_CONFIG.deepMaxOutputTokensCap);
  assert.equal(config.deepPendingScanMs, DEFAULT_CONFIG.deepPendingScanMs);
  assert.equal(config.deepMaxContentBytes, DEFAULT_CONFIG.deepMaxContentBytes);
});

test('zod 配置结构声明了全部 volatile 与新增键', async () => {
  assert.ok(Config, 'Config schema 必须导出');
  const { volatile } = await readSchemaKeys();
  for (const key of ['deepMaxOutputTokensCap', 'deepPendingScanMs', 'deepReasoningEffort', 'retrievalEnabled', 'memoirEnabled']) {
    assert.ok(volatile.includes(key) && VOLATILE_KEYS.includes(key), `${key} 必须是可热更新的 volatile 键`);
  }
  // 非 volatile 但必须存在的新键
  const defaults = Object.keys(DEFAULT_CONFIG);
  for (const key of ['deepMaxContentBytes', 'deepTimeoutMs']) {
    assert.ok(defaults.includes(key), `${key} 必须在 DEFAULT_CONFIG 中`);
  }
});
