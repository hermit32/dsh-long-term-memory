import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONFIGURE = path.join(ROOT, 'install', 'configure-profile.mjs');
const TEMPLATE = path.join(ROOT, 'install', 'config.template.yml');

function tempProfile(t, { patch } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch ?? '# test profile\n[]\n');
  return { dir, profileDir };
}
function fillTemplate(workspace, memoryDir, globalDir) {
  return fs.readFileSync(TEMPLATE, 'utf8')
    .replaceAll('{{PRIVATE_WORKSPACE}}', workspace.replaceAll("'", "''"))
    .replaceAll('{{MEMORY_DIR}}', memoryDir.replaceAll("'", "''"))
    .replaceAll('{{GLOBAL_MEMORY_DIR}}', globalDir.replaceAll("'", "''"));
}
function run(args) {
  return spawnSync(process.execPath, [CONFIGURE, ...args], { encoding: 'utf8' });
}
function readProfile(profileDir) {
  return {
    pkg: JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')),
    patch: fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'),
  };
}
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

test('全新安装：替换空 patch、写入完整配置、依赖与 bundles，并保留可回滚副本', (t) => {
  const { dir, profileDir } = tempProfile(t);
  const workspace = path.join(dir, 'workspace');
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  const backupDir = path.join(dir, 'backup');
  const originalPatch = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  const originalPackage = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
  const result = run(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir, '--backup-dir', backupDir]);
  assert.equal(result.status, 0, result.stderr);
  const { pkg, patch } = readProfile(profileDir);
  assert.equal(pkg.dependencies['dsh-memory-feiyu'], `link:${ROOT.replace(/\\/g, '/')}`);
  assert.ok(pkg.dsh.profile.bundles.includes('dsh-memory-feiyu'));
  assert.match(patch, /- id: dsh-memory-feiyu/);
  assert.match(patch, /curatorEnabled: true/);
  assert.match(patch, /longTermMode: 'apply'/);
  assert.match(patch, /embeddingEnabled: true/);
  assert.match(patch, /assistedEnabled: false/);
  assert.match(patch, /assistedShadow: true/);
  assert.ok(patch.includes(`privateWorkspace: '${workspace.replaceAll("'", "''")}'`));
  assert.ok(patch.includes(`memoryDir: '${memoryDir.replaceAll("'", "''")}'`));
  assert.ok(patch.includes(`globalMemoryDir: '${globalDir.replaceAll("'", "''")}'`));
  assert.equal(fs.readFileSync(path.join(backupDir, 'cordis.patch.yml'), 'utf8'), originalPatch);
  assert.equal(fs.readFileSync(path.join(backupDir, 'package.json'), 'utf8'), originalPackage);
  assert.ok(fs.existsSync(path.join(backupDir, 'meta.json')));
});

test('升级：保留已有值、补齐缺失键、不因模板差异强制覆盖', (t) => {
  const workspace = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-a');
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  let patch = fillTemplate(workspace, memoryDir, globalDir);
  patch = patch.replace('curatorThresholdTurns: 20', 'curatorThresholdTurns: 99');
  patch = patch.replace(/^\s*historyRebuildDir:.*\r?\n/m, '');
  const { dir, profileDir } = tempProfile(t, { patch });
  const result = run(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace]);
  assert.equal(result.status, 0, result.stderr);
  const after = readProfile(profileDir).patch;
  assert.match(after, /curatorThresholdTurns: 99/);
  assert.match(after, /historyRebuildDir: ''/);
  assert.ok(after.includes(`privateWorkspace: '${workspace.replaceAll("'", "''")}'`));
  assert.ok(after.includes(`memoryDir: '${memoryDir.replaceAll("'", "''")}'`));
  assert.ok(after.includes(`globalMemoryDir: '${globalDir.replaceAll("'", "''")}'`));
  assert.ok(result.stderr.includes('补齐缺失配置键'));
  assert.ok(fs.existsSync(path.join(dir, 'profile', 'package.json')));
});

test('升级遇到工作区/记忆路径冲突：默认停止且不写入', (t) => {
  const workspaceA = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-a');
  const memoryA = path.join(workspaceA, '.dsh', 'memories-feiyu');
  const globalA = path.join(memoryA, 'global');
  const { dir, profileDir } = tempProfile(t, { patch: fillTemplate(workspaceA, memoryA, globalA) });
  const beforePackage = sha(path.join(profileDir, 'package.json'));
  const beforePatch = sha(path.join(profileDir, 'cordis.patch.yml'));
  const result = run(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-b'), '--backup-dir', path.join(dir, 'backup')]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /路径冲突/);
  assert.match(result.stderr, /不会迁移/);
  assert.equal(sha(path.join(profileDir, 'package.json')), beforePackage);
  assert.equal(sha(path.join(profileDir, 'cordis.patch.yml')), beforePatch);
  assert.equal(fs.existsSync(path.join(dir, 'backup', 'meta.json')), false);
});

test('升级路径冲突时可用 --keep-existing-paths 保留原路径并补齐新键', (t) => {
  const workspaceA = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-a');
  const memoryA = path.join(workspaceA, '.dsh', 'memories-feiyu');
  const globalA = path.join(memoryA, 'global');
  let patch = fillTemplate(workspaceA, memoryA, globalA);
  patch = patch.replace(/^\s*historyRebuildDir:.*\r?\n/m, '');
  const { profileDir } = tempProfile(t, { patch });
  const result = run(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-b'), '--keep-existing-paths']);
  assert.equal(result.status, 0, result.stderr);
  const after = readProfile(profileDir).patch;
  assert.ok(after.includes(`privateWorkspace: '${workspaceA.replaceAll("'", "''")}'`));
  assert.ok(after.includes(`memoryDir: '${memoryA.replaceAll("'", "''")}'`));
  assert.ok(after.includes(`globalMemoryDir: '${globalA.replaceAll("'", "''")}'`));
  assert.match(after, /historyRebuildDir: ''/);
});

test('--confirm-overwrite 展示差异、覆盖模板并可用备份恢复原 profile', (t) => {
  const workspaceA = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-a');
  const memoryA = path.join(workspaceA, '.dsh', 'memories-feiyu');
  const globalA = path.join(memoryA, 'global');
  let patch = fillTemplate(workspaceA, memoryA, globalA);
  patch = patch.replace('curatorThresholdTurns: 20', 'curatorThresholdTurns: 99');
  const { dir, profileDir } = tempProfile(t, { patch });
  const before = readProfile(profileDir);
  const beforePackage = sha(path.join(profileDir, 'package.json'));
  const beforePatch = sha(path.join(profileDir, 'cordis.patch.yml'));
  const workspaceB = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-b');
  const memoryB = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-store-b');
  const globalB = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-global-b');
  const backupDir = path.join(dir, 'backup-overwrite');
  const result = run(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspaceB, '--memory-dir', memoryB, '--global-memory-dir', globalB, '--confirm-overwrite', '--backup-dir', backupDir]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /配置覆盖差异/);
  const after = readProfile(profileDir).patch;
  assert.match(after, /curatorThresholdTurns: 20/);
  assert.ok(after.includes(`privateWorkspace: '${workspaceB.replaceAll("'", "''")}'`));
  assert.ok(after.includes(`memoryDir: '${memoryB.replaceAll("'", "''")}'`));
  assert.ok(after.includes(`globalMemoryDir: '${globalB.replaceAll("'", "''")}'`));
  assert.ok(fs.existsSync(path.join(backupDir, 'meta.json')));

  const restore = spawnSync(process.execPath, [CONFIGURE, '--restore', '--profile-dir', profileDir, '--backup-dir', backupDir], { encoding: 'utf8' });
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(sha(path.join(profileDir, 'package.json')), beforePackage);
  assert.equal(sha(path.join(profileDir, 'cordis.patch.yml')), beforePatch);
  assert.deepEqual(readProfile(profileDir), before);
});

test('--confirm-overwrite 改变工作区但未显式给出新记忆路径时停止，不迁移记忆', (t) => {
  const workspaceA = path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-a');
  const memoryA = path.join(workspaceA, '.dsh', 'memories-feiyu');
  const globalA = path.join(memoryA, 'global');
  const { dir, profileDir } = tempProfile(t, { patch: fillTemplate(workspaceA, memoryA, globalA) });
  const beforePackage = sha(path.join(profileDir, 'package.json'));
  const beforePatch = sha(path.join(profileDir, 'cordis.patch.yml'));
  const result = run(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', path.join(process.platform === 'win32' ? 'C:' : '/', 'memory-workspace-b'), '--confirm-overwrite', '--backup-dir', path.join(dir, 'backup')]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /未显式指定新的 --memory-dir/);
  assert.equal(sha(path.join(profileDir, 'package.json')), beforePackage);
  assert.equal(sha(path.join(profileDir, 'cordis.patch.yml')), beforePatch);
});
