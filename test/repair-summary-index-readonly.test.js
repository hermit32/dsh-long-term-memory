import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'repair-summary-index.mjs');

function snapshot(dir) {
  const rows = [];
  function walk(current, rel) {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        rows.push({ type: 'dir', path: childRel });
        walk(full, childRel);
      } else if (entry.isFile()) {
        rows.push({
          type: 'file',
          path: childRel,
          bytes: fs.statSync(full).size,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        });
      }
    }
  }
  walk(dir, '');
  return rows;
}

function run(memoryDir) {
  return spawnSync(process.execPath, [SCRIPT, '--memory-dir', memoryDir], {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

test('repair-summary-index 无 --apply 时不创建任何文件（缺失索引的目录树/哈希不变）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-readonly-repair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memoryDir = path.join(root, 'memories');
  fs.mkdirSync(path.join(memoryDir, 'summary_history'), { recursive: true });
  fs.writeFileSync(path.join(memoryDir, 'summary_history', '0001.md'), '<!-- feiyu-summary v1 -->\n\n# 旧版本\n');
  const before = snapshot(memoryDir);
  const result = run(memoryDir);
  assert.equal(result.status, 1, '索引缺失应报告不一致（不修复）');
  assert.deepEqual(snapshot(memoryDir), before, '检查模式不得新增、删除或改写任何文件/目录');
  assert.equal(fs.existsSync(path.join(memoryDir, 'raw_memories.md')), false, '不得触发 store.init() 生成记忆文件');
  assert.equal(fs.existsSync(path.join(memoryDir, 'journal.jsonl')), false);
  assert.equal(fs.existsSync(path.join(memoryDir, 'summary_history', 'index.json')), false);
});

test('repair-summary-index 无 --apply 时对空目录也保持完全只读', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-readonly-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memoryDir = path.join(root, 'memories');
  fs.mkdirSync(memoryDir, { recursive: true });
  const before = snapshot(memoryDir);
  const beforeRoot = snapshot(root);
  const result = run(memoryDir);
  assert.equal(result.status, 0);
  assert.deepEqual(snapshot(memoryDir), before);
  assert.deepEqual(snapshot(root), beforeRoot, '不得在受检目录之外落盘');
});

test('repair-summary-index 无 --apply 时不修改已有 index.json', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-readonly-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memoryDir = path.join(root, 'memories');
  fs.mkdirSync(path.join(memoryDir, 'summary_history'), { recursive: true });
  fs.writeFileSync(path.join(memoryDir, 'summary_history', '0001.md'), '<!-- feiyu-summary v1 -->\n\n# 旧版本\n');
  fs.writeFileSync(path.join(memoryDir, 'summary_history', 'index.json'), JSON.stringify({ version: 1, maxVersion: 1, entries: { 1: { version: 1, file: '0001.md', hash: 'wrong', bytes: 1 } } }, null, 2));
  const before = snapshot(root);
  const result = run(memoryDir);
  assert.equal(result.status, 1);
  assert.deepEqual(snapshot(root), before);
});
