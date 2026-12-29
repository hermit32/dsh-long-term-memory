import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONFIGURE = path.join(ROOT, 'install', 'configure-profile.mjs');
const INSTALL = path.join(ROOT, 'install', 'install.ps1');
const TEMPLATE = path.join(ROOT, 'install', 'config.template.yml');

function shaFile(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function fillTemplate(workspace, memoryDir, globalDir) {
  return fs.readFileSync(TEMPLATE, 'utf8')
    .replaceAll('{{PRIVATE_WORKSPACE}}', workspace.replaceAll("'", "''"))
    .replaceAll('{{MEMORY_DIR}}', memoryDir.replaceAll("'", "''"))
    .replaceAll('{{GLOBAL_MEMORY_DIR}}', globalDir.replaceAll("'", "''"));
}
function tempProfile(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-rollback-test',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`);
  if (options.patch !== undefined) fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), options.patch);
  if (options.lock !== undefined) fs.writeFileSync(path.join(profileDir, 'pnpm-lock.yaml'), options.lock);
  return { dir, profileDir };
}
function runConfigure(args) {
  return spawnSync(process.execPath, [CONFIGURE, ...args], { encoding: 'utf8' });
}

test('备份目录已存在（含旧备份）时拒绝复用，不写 profile，也不恢复旧备份', (t) => {
  const { dir, profileDir } = tempProfile(t);
  const workspace = path.join(dir, 'workspace');
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  const backupDir = path.join(dir, 'backup-old');
  const first = runConfigure(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir, '--backup-dir', backupDir, '--install-id', 'install-one']);
  assert.equal(first.status, 0, first.stderr);
  const pkgAfterFirst = shaFile(path.join(profileDir, 'package.json'));
  const patchAfterFirst = shaFile(path.join(profileDir, 'cordis.patch.yml'));
  const oldBackupMeta = shaFile(path.join(backupDir, 'meta.json'));
  const second = runConfigure(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir, '--backup-dir', backupDir, '--install-id', 'install-two']);
  assert.notEqual(second.status, 0, '已存在的备份目录必须拒绝');
  assert.equal(shaFile(path.join(profileDir, 'package.json')), pkgAfterFirst, 'profile package.json 不应改变');
  assert.equal(shaFile(path.join(profileDir, 'cordis.patch.yml')), patchAfterFirst, 'profile patch 不应改变');
  assert.equal(shaFile(path.join(backupDir, 'meta.json')), oldBackupMeta, '旧备份不应被改写');
});

test('备份文件 SHA-256 不一致时拒绝恢复，且在校验完成前不写任何目标文件', (t) => {
  const { dir, profileDir } = tempProfile(t, { lock: 'old-lock\n' });
  const workspace = path.join(dir, 'workspace');
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  const backupDir = path.join(dir, 'backup');
  const created = runConfigure(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir, '--backup-dir', backupDir, '--install-id', 'install-sha']);
  assert.equal(created.status, 0, created.stderr);
  const targetPkg = shaFile(path.join(profileDir, 'package.json'));
  const targetPatch = shaFile(path.join(profileDir, 'cordis.patch.yml'));
  // 篡改备份中的 lock 文件；若恢复在校验前就写 package.json/patch，二者会被恢复成旧值。
  fs.writeFileSync(path.join(backupDir, 'pnpm-lock.yaml'), 'tampered\n');
  const restored = runConfigure(['--restore', '--profile-dir', profileDir, '--backup-dir', backupDir]);
  assert.notEqual(restored.status, 0, '备份 SHA-256 不一致必须失败');
  assert.equal(shaFile(path.join(profileDir, 'package.json')), targetPkg, '目标 package.json 不应被写入');
  assert.equal(shaFile(path.join(profileDir, 'cordis.patch.yml')), targetPatch, '目标 patch 不应被写入');
});

test('备份目录不存在时恢复命令返回非零退出码', (t) => {
  const { dir, profileDir } = tempProfile(t);
  const missing = path.join(dir, 'does-not-exist');
  const restored = runConfigure(['--restore', '--profile-dir', profileDir, '--backup-dir', missing]);
  assert.notEqual(restored.status, 0);
  assert.match(restored.stderr, /备份目录不存在/);
});

test('备份元数据不完整、安装标识不符或 profile 不符时拒绝恢复', (t) => {
  const { dir, profileDir } = tempProfile(t);
  const workspace = path.join(dir, 'workspace');
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  const backupDir = path.join(dir, 'backup');
  const created = runConfigure(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir, '--backup-dir', backupDir, '--install-id', 'install-owner']);
  assert.equal(created.status, 0, created.stderr);
  const metaFile = path.join(backupDir, 'meta.json');
  const originalMeta = fs.readFileSync(metaFile, 'utf8');
  const beforePkg = shaFile(path.join(profileDir, 'package.json'));

  const wrongId = runConfigure(['--restore', '--profile-dir', profileDir, '--backup-dir', backupDir, '--install-id', 'another-install']);
  assert.notEqual(wrongId.status, 0, 'installId 不符必须拒绝');
  assert.equal(shaFile(path.join(profileDir, 'package.json')), beforePkg);

  const meta = JSON.parse(originalMeta);
  meta.complete = false;
  fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  const incomplete = runConfigure(['--restore', '--profile-dir', profileDir, '--backup-dir', backupDir]);
  assert.notEqual(incomplete.status, 0, 'complete=false 必须拒绝');
  assert.equal(shaFile(path.join(profileDir, 'package.json')), beforePkg);

  const otherMeta = JSON.parse(originalMeta);
  otherMeta.profileDir = path.join(dir, 'other-profile');
  fs.writeFileSync(metaFile, `${JSON.stringify(otherMeta, null, 2)}\n`);
  const wrongProfile = runConfigure(['--restore', '--profile-dir', profileDir, '--backup-dir', backupDir]);
  assert.notEqual(wrongProfile.status, 0, '所属 profile 不符必须拒绝');
  assert.equal(shaFile(path.join(profileDir, 'package.json')), beforePkg);
});

test('目标文件在备份后被外部修改时停止自动恢复并保留备份', (t) => {
  const { dir, profileDir } = tempProfile(t);
  const workspace = path.join(dir, 'workspace');
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  const backupDir = path.join(dir, 'backup');
  const created = runConfigure(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir, '--backup-dir', backupDir, '--install-id', 'install-external']);
  assert.equal(created.status, 0, created.stderr);
  const target = path.join(profileDir, 'package.json');
  const externallyModified = `${fs.readFileSync(target, 'utf8')}\n`;
  fs.writeFileSync(target, externallyModified);
  const metaBefore = shaFile(path.join(backupDir, 'meta.json'));
  const restored = runConfigure(['--restore', '--profile-dir', profileDir, '--backup-dir', backupDir]);
  assert.notEqual(restored.status, 0, '外部修改目标后恢复必须拒绝');
  assert.match(restored.stderr, /外部修改/);
  assert.equal(fs.readFileSync(target, 'utf8'), externallyModified, '不得强制覆盖外部修改');
  assert.equal(shaFile(path.join(backupDir, 'meta.json')), metaBefore, '备份应保留');
});

test('配置无变化时仍创建完整备份；pnpm 修改锁文件后失败可自动回滚', (t) => {
  if (process.platform !== 'win32') { t.skip('Windows-only installer test'); return; }
  const { dir } = tempProfile(t);
  const home = path.join(dir, 'dsh-home');
  const profileDir = path.join(home, 'profiles', 'same-config');
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-same-config',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`);
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), fillTemplate(workspace, memoryDir, globalDir));
  fs.writeFileSync(path.join(profileDir, 'pnpm-lock.yaml'), 'lock-before: true\n');
  // 先完成一次配置（使用备份目录之外的临时备份），让 profile 与安装器目标状态一致。
  const pre = runConfigure(['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir, '--backup-dir', path.join(dir, 'pre-backup'), '--install-id', 'prepare']);
  assert.equal(pre.status, 0, pre.stderr);
  const packageBefore = shaFile(path.join(profileDir, 'package.json'));
  const patchBefore = shaFile(path.join(profileDir, 'cordis.patch.yml'));
  const lockBefore = fs.readFileSync(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8');

  const fakeBin = path.join(dir, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  // 模拟 pnpm 改写锁文件后再失败。
  const fakeLock = path.join(dir, 'new-lock.yaml');
  fs.writeFileSync(fakeLock, JSON.stringify({ importers: { '.': { dependencies: {
    'dsh-memory-feiyu': { specifier: 'link:' + ROOT.replaceAll('\\', '/') },
  } } } }));
  fs.writeFileSync(path.join(fakeBin, 'pnpm.cmd'), `@echo off\r\ncopy /Y "${fakeLock}" "${path.join(profileDir, 'pnpm-lock.yaml')}" >nul\r\nexit /b 1\r\n`, 'ascii');
  const env = { ...process.env, PATH: `${fakeBin};${process.env.PATH ?? ''}` };
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL,
    '-Workspace', workspace, '-Profile', 'same-config', '-DshHome', home,
    '-SkipNodeDeps', '-SkipEmbedding',
  ], { encoding: 'utf8', env, timeout: 120000 });
  assert.notEqual(result.status, 0, '模拟 pnpm 失败应导致安装失败');
  assert.equal(shaFile(path.join(profileDir, 'package.json')), packageBefore, 'package.json 应回滚');
  assert.equal(shaFile(path.join(profileDir, 'cordis.patch.yml')), patchBefore, 'cordis.patch.yml 应回滚');
  assert.equal(fs.readFileSync(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8'), lockBefore, 'pnpm 修改的锁文件应回滚到安装前');
  const backupsRoot = path.join(profileDir, '.memory-install-backups');
  const backupNames = fs.existsSync(backupsRoot) ? fs.readdirSync(backupsRoot).filter((name) => name !== path.basename(path.dirname(path.join(dir, 'pre-backup')))) : [];
  assert.ok(fs.readdirSync(backupsRoot).length >= 1, '应存在本次安装的完整备份');
  void backupNames;
});

test('配置无变化时 configure-profile 仍返回备份目录（changed:false 也有可回滚副本）', (t) => {
  const { dir, profileDir } = tempProfile(t);
  const workspace = path.join(dir, 'workspace');
  const memoryDir = path.join(workspace, '.dsh', 'memories-feiyu');
  const globalDir = path.join(memoryDir, 'global');
  const args = ['--profile-dir', profileDir, '--plugin-dir', ROOT, '--workspace', workspace, '--memory-dir', memoryDir, '--global-memory-dir', globalDir];
  const first = runConfigure([...args, '--backup-dir', path.join(dir, 'backup-1'), '--install-id', 'first']);
  assert.equal(first.status, 0, first.stderr);
  const second = runConfigure([...args, '--backup-dir', path.join(dir, 'backup-2'), '--install-id', 'second']);
  assert.equal(second.status, 0, second.stderr);
  const parsed = JSON.parse(second.stdout);
  assert.equal(parsed.changed, false);
  assert.equal(fs.existsSync(path.join(dir, 'backup-2', 'meta.json')), true, '无配置变化也应创建完整备份');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'backup-2', 'meta.json'), 'utf8'));
  assert.equal(meta.complete, true);
  assert.equal(meta.installId, 'second');
});

for (const name of ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml']) {
  test('安装状态登记不得认可外部改写的 ' + name, (t) => {
    const { dir, profileDir } = tempProfile(t);
    const backup = path.join(dir, 'backup');
    const args = ['--profile-dir', profileDir, '--backup-dir', backup, '--install-id', 'edited'];
    const setup = runConfigure([...args, '--workspace', path.join(dir, 'workspace'), '--plugin-dir', ROOT]);
    assert.equal(setup.status, 0, setup.stderr);
    const file = path.join(profileDir, name);
    const meta = path.join(backup, 'meta.json');
    const before = shaFile(meta);
    fs.appendFileSync(file, name === 'pnpm-lock.yaml' ? 'external: true\\n' : '\\n');
    const changed = shaFile(file);
    assert.notEqual(runConfigure([...args, '--record-state', '--pnpm-finished']).status, 0);
    assert.equal(shaFile(meta), before);
    assert.notEqual(runConfigure([...args, '--restore']).status, 0);
    assert.equal(shaFile(file), changed);
  });
}

test('pnpm 输出与本次 link 依赖相符时，允许登记并回滚锁文件', (t) => {
  const { dir, profileDir } = tempProfile(t, { lock: 'before: true\\n' });
  const file = path.join(profileDir, 'pnpm-lock.yaml');
  const old = shaFile(file);
  const args = ['--profile-dir', profileDir, '--backup-dir', path.join(dir, 'backup'), '--install-id', 'locked'];
  assert.equal(runConfigure([...args, '--workspace', path.join(dir, 'workspace'), '--plugin-dir', ROOT]).status, 0);
  const specifier = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'))).dependencies['dsh-memory-feiyu'];
  fs.writeFileSync(file, JSON.stringify({ importers: { '.': { dependencies: { 'dsh-memory-feiyu': { specifier } } } } }));
  assert.equal(runConfigure([...args, '--record-state', '--pnpm-finished']).status, 0);
  assert.equal(runConfigure([...args, '--restore']).status, 0);
  assert.equal(shaFile(file), old);
});
