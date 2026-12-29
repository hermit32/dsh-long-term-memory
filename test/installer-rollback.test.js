import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const INSTALL = path.join(ROOT, 'install', 'install.ps1');
const TEMPLATE = path.join(ROOT, 'install', 'config.template.yml');

function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function fillTemplate(workspace, memoryDir, globalDir) {
  return fs.readFileSync(TEMPLATE, 'utf8')
    .replaceAll('{{PRIVATE_WORKSPACE}}', workspace.replaceAll("'", "''"))
    .replaceAll('{{MEMORY_DIR}}', memoryDir.replaceAll("'", "''"))
    .replaceAll('{{GLOBAL_MEMORY_DIR}}', globalDir.replaceAll("'", "''"));
}

test('安装器在配置写入后失败时恢复原 profile 配置', (t) => {
  if (process.platform !== 'win32') { t.skip('Windows-only installer test'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-install-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'dsh-home');
  const profileDir = path.join(home, 'profiles', 'test-profile');
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-rollback-test',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`);
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  let patch = fillTemplate(workspace, memoryDir, globalDir);
  patch = patch.replace(/^\s*historyRebuildDir:.*\r?\n/m, '');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch);
  const packageBefore = sha(path.join(profileDir, 'package.json'));
  const patchBefore = sha(path.join(profileDir, 'cordis.patch.yml'));

  const fakeBin = path.join(dir, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, 'pnpm.cmd'), '@echo off\r\necho fake pnpm failure 1^>^&2\r\nexit /b 1\r\n', 'ascii');

  const env = { ...process.env, PATH: `${fakeBin};${process.env.PATH ?? ''}` };
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL,
    '-Workspace', workspace, '-Profile', 'test-profile', '-DshHome', home,
    '-SkipNodeDeps', '-SkipEmbedding',
  ], { encoding: 'utf8', env, timeout: 120000 });

  assert.notEqual(result.status, 0, 'fake pnpm 应导致安装失败');
  assert.equal(sha(path.join(profileDir, 'package.json')), packageBefore, 'package.json 应恢复');
  assert.equal(sha(path.join(profileDir, 'cordis.patch.yml')), patchBefore, 'cordis.patch.yml 应恢复');
  assert.match(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'), /"dependencies": \{\}/, '依赖不应残留');
  const backups = path.join(profileDir, '.memory-install-backups');
  assert.ok(fs.existsSync(backups), '应保留配置回滚副本');
  assert.ok(fs.readdirSync(backups).length >= 1);
});
