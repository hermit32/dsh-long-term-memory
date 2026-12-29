import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

// 这些测试只使用仓库内的虚构示例文件，不依赖任何真实工作区或私人人设。
const examples = path.resolve(import.meta.dirname, '..', 'examples');
const agentsPath = path.join(examples, 'AGENTS.example.md');
const personaPath = path.join(examples, 'PERSONA.example.md');
const memorySummaryPath = path.join(examples, 'demo-memory', 'memories-feiyu', 'memory_summary.md');

test('AGENTS 示例是工作区级固定人设，不是全局配置', async () => {
  const text = await readFile(agentsPath, 'utf8');
  assert.match(text, /只适用于 `C:\\memory-workspace` 工作区/);
  assert.match(text, /名字：小满/);
  assert.match(text, /自称：我/);
  assert.match(text, /对用户的称呼：你/);
  assert.match(text, /默认简体中文/);
  assert.match(text, /memory_search/);
  assert.match(text, /不跨工作区读写私人记忆/);
  assert.equal(text.includes('用户酱'), false);
  assert.ok((await stat(agentsPath)).size < 65536);
});

test('PERSONA 示例覆盖虚构外观、性格和一致性要求', async () => {
  const text = await readFile(personaPath, 'utf8');
  for (const needle of [
    '黄铜台灯',
    '墨绿色灯罩',
    '暖白色灯光',
    '平稳、直接',
    '不谄媚',
    '不确定',
    '长篇模式',
    '不参与记忆摘要',
    '始终使用第一人称',
  ]) {
    assert.ok(text.includes(needle), needle);
  }
});

test('固定人设没有被写进虚构示例的长期记忆摘要', async () => {
  const text = await readFile(memorySummaryPath, 'utf8');
  assert.ok(text.includes('阿澈'), '示例摘要应使用虚构用户「阿澈」');
  assert.equal(text.includes('人设档案'), false);
  assert.equal(text.includes('黄铜台灯'), false);
  assert.equal(text.includes('墨绿色灯罩'), false);
});

test('示例人设文件位于 examples 目录', async () => {
  assert.equal(path.dirname(agentsPath), examples);
  assert.equal(path.dirname(personaPath), examples);
});
