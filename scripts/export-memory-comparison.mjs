#!/usr/bin/env node
/** 导出新旧长期摘要/浮动核心/共同回忆录正文，供人工阅读；只读重建目录与旧快照。 */
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { MemoirStore } from '../lib/memoir.js';

const outDir = process.argv[2];
const targetDir = process.argv[3];
if (!outDir || !targetDir) throw new Error('用法: node scripts/export-memory-comparison.mjs <rebuild-out-dir> <target-dir>');
const oldDir = path.join(outDir, 'old-snapshot');
const newDir = path.join(outDir, 'memory');
await fs.promises.mkdir(targetDir, { recursive: true });

async function readAll(memoryDir) {
  const store = new MemoryStore({ memoryDir, now: () => new Date() });
  await store.init();
  const summary = await store.readSummary();
  const core = new FloatingCore({ memoryDir });
  await core.init();
  const memoir = new MemoirStore({ memoryDir });
  await memoir.init();
  return { summary, core: core.list(), memoir: await memoir.list() };
}

const oldMem = await readAll(oldDir);
const newMem = await readAll(newDir);

await fs.promises.writeFile(path.join(targetDir, '01-长期摘要对照.md'), [
  '# 长期记忆摘要对照（旧 → 新）', '',
  '说明：以下为完整正文，未做统计摘要；旧稿来自生产快照，新稿来自 2C4 独立重建。', '',
  '## 旧长期摘要', '', oldMem.summary.trim(), '',
  '## 新长期摘要（2C4 第一版候选）', '', newMem.summary.trim(), '',
].join('\n'));

const coreText = (items) => items.length === 0 ? '（无）' : items.map((item, index) => [
  `### ${index + 1}. ${item.title || '（无标题）'}`,
  `- ID: ${item.id}`,
  `- 固定: ${item.pinned ? '是' : '否'}`,
  `- 来源: ${(item.sources ?? []).join(', ') || '（无）'}`,
  `- 更新: ${item.updatedAt || item.createdAt || ''}`,
  '', String(item.body ?? '').trim(), '',
].join('\n')).join('\n');
await fs.promises.writeFile(path.join(targetDir, '02-浮动核心对照.md'), [
  '# 浮动核心对照（旧 → 新）', '',
  `## 旧浮动核心（${oldMem.core.length} 条）`, '', coreText(oldMem.core), '',
  `## 新浮动核心（2C4 第一版，${newMem.core.length} 条）`, '', coreText(newMem.core), '',
].join('\n'));

const memoirText = (items) => items.length === 0 ? '（无）' : items.map((item, index) => [
  `### ${index + 1}. ${item.title || '（无标题）'}`,
  `- ID: ${item.id}`,
  `- 时间: ${item.at || ''}`,
  `- 分类: ${item.category || ''}`,
  `- 情感: ${item.affect ?? ''}`,
  `- 状态: ${item.status || 'active'}`,
  `- 关联记忆: ${(item.related ?? []).join(', ') || '（无）'}`,
  '', `**背景**：${item.background || '（无）'}`, '', `**经过**：${item.course || '（无）'}`, '', `**后续/意义**：${item.followup || '（无）'}`, '', `**引文**：${item.quote || '（无）'}`, '',
].join('\n')).join('\n');
await fs.promises.writeFile(path.join(targetDir, '03-共同回忆录对照.md'), [
  '# 共同回忆录对照（旧 → 新）', '',
  `## 旧共同回忆录（${oldMem.memoir.length} 条）`, '', memoirText(oldMem.memoir), '',
  `## 新共同回忆录（2C4 第一版，${newMem.memoir.length} 条）`, '', memoirText(newMem.memoir), '',
].join('\n'));

console.log(JSON.stringify({
  targetDir,
  files: ['01-长期摘要对照.md', '02-浮动核心对照.md', '03-共同回忆录对照.md'],
  old: { summaryChars: oldMem.summary.length, core: oldMem.core.length, memoir: oldMem.memoir.length },
  new: { summaryChars: newMem.summary.length, core: newMem.core.length, memoir: newMem.memoir.length },
}, null, 2));
