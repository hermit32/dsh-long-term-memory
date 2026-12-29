import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

test('插件清单声明 bundle patch 和入口', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-memory-feiyu');
  assert.equal(pkg.version, '2.4.0');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.exports['.'], './lib/index.js');
  assert.equal(pkg.exports['./client'], './lib/client.js');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-general'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-workspace-files'));
  assert.ok(pkg.files.includes('lib'));
  assert.ok(pkg.files.includes('icon.svg'));
});

test('生效配置包含全部预算和工作区路径', async () => {
  const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8');
  for (const needle of [
    "privateWorkspace: 'C:\\memory-workspace'",
    "memoryDir: 'C:\\memory-workspace\\.dsh\\memories-feiyu'",
    "globalMemoryDir: 'C:\\memory-workspace\\.dsh\\memories-feiyu\\global'",
    'scopeMaxBytes: 0',
    'scopeMaxTokens: 0',
    'maxBytes: 0',
    'globalMaxBytes: 0',
    'consolidateMaxBytes: 36000',
    'consolidateMaxTokens: 8192',
    'curateMaxBytes: 64000',
    'curateMaxTokens: 2000',
    'curateEntriesShown: 80',
    'keepSummaryVersions: 30',
    'rawArchiveMaxBytes: 900000',
    'maxActiveMemories: 500',
    'injectIndex: true',
    'indexMaxBytes: 0',
    'indexMaxTokens: 0',
    'contextBudgetRatio: 0',
    'contextBudgetHardRatio: 0',
    'fallbackContextTokens: 8192',
    'autoSummary: true',
    'digestMaxBytes: 12000',
    'digestMaxTokens: 4000',
    'fullSyncChangedEntries: 12',
    'fullSyncOnDelete: true',
    'longTermMode: apply',
    'curatorEnabled: true',
    'curatorBackfill: false',
    'curatorMaxOutputTokens: 4000',
    'coreEnabled: true',
    'coreMaxItems: 10',
    'coreMaxBytes: 0',
    'dreamingEnabled: true',
    'dreamingIntervalHours: 24',
    'dreamingMaxOutputTokens: 6000',
    'dreamingMaxOutputTokensCap: 16000',
    'deepEnabled: true',
    'deepIncrementalEnabled: true',
    'deepConsolidationEnabled: true',
    'deepMemoirEnabled: true',
    'memoirEnabled: true',
    'retrievalEnabled: true',
    'retrievalMaxBytes: 24000',
    'retrievalMaxTokens: 6000',
    'embeddingEnabled: true',
    'embeddingModelTag: bge-m3-onnx-int8',
    'embeddingModelVersion: v1',
    'memoryModelProvider: deepseek-account',
    'memoryModel: deepseek-flash',
    'memoryReasoningEffort: low',
    'assistedEnabled: false',
    'assistedShadow: true',
    'assistedTriggerMode: always',
    'assistedProvider: deepseek-account',
    'assistedModel: deepseek-flash',
    'usageHalfLifeDays: 30',
    'hitStatsMode: observe',
    'activityGraceHours: 24',
    'archiveRecallLimit: 20',
  ]) {
    assert.ok(patch.includes(needle), needle);
  }
});

test('源码模块齐全', async () => {
  for (const file of [
    'lib/store.js',
    'lib/summary.js',
    'lib/index.js',
    'lib/feiyu.js',
    'lib/injection.js',
    'lib/curator.js',
    'lib/search.js',
    'lib/client.js',
    'lib/usage.js',
    'lib/activity.js',
    'lib/core.js',
    'lib/dreaming.js',
    'lib/types/index.d.ts',
  ]) {
    assert.ok((await stat(path.join(root, file))).isFile(), file);
  }
});

test('图标和本地化元数据有效', async () => {
  const icon = await readFile(path.join(root, 'icon.svg'), 'utf8');
  assert.match(icon, /^<svg[\s>]/);
  assert.match(icon, /<\/svg>\s*$/);
  const zh = JSON.parse(await readFile(path.join(root, 'locale', 'zh.json'), 'utf8'));
  const en = JSON.parse(await readFile(path.join(root, 'locale', 'en.json'), 'utf8'));
  assert.ok(zh.meta.title.length > 0);
  assert.ok(zh.meta.description.length > 0);
  assert.ok(en.meta.title.length > 0);
  assert.ok(en.meta.description.length > 0);
});
