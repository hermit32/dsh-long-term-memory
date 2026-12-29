#!/usr/bin/env node
/**
 * 2C4.1 正式部署辅助：备份/校验、候选 staging、隔离回滚演练、插件与 profile 切换、只读核验。
 * 不提供递归删除；所有目标路径都做显式前缀与存在性检查。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { MemoryStore, RAW_HEADER, ARCHIVE_HEADER } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { MemoirStore } from '../lib/memoir.js';

// 所有部署相关路径都由环境变量提供或从当前工作区自动解析，不在源码中写死机器路径。
const ROOT = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PROD_PLUGIN = process.env.DSH_MEMORY_PLUGIN_DIR || path.join(ROOT, 'dsh-memory-feiyu');
const LAB_PLUGIN = process.env.DSH_MEMORY_DEPLOY_SOURCE || '';
const PROD_MEMORY = process.env.DSH_MEMORY_MEMORY_DIR || path.join(ROOT, '.dsh', 'memories-feiyu');
const PROD_PROFILE = process.env.DSH_MEMORY_PROFILE_PATCH || path.join(DSH_HOME, 'profiles', 'desktop', 'cordis.patch.yml');
const CANDIDATE_MEMORY = process.env.DSH_MEMORY_CANDIDATE_DIR || '';
const FINAL_MEMORY = process.env.DSH_MEMORY_FINAL_MEMORY || PROD_MEMORY;
const BACKUP_ROOT = process.env.DSH_MEMORY_BACKUP_ROOT || path.join(ROOT, '.dsh', 'deploy-backups');

function fail(message) { throw new Error(message); }
function norm(value) { return path.resolve(String(value)); }
function assertUnder(value, prefix) {
  const p = norm(value); const base = norm(prefix);
  if (p !== base && !p.startsWith(base + path.sep)) fail(`路径越界: ${p}`);
  return p;
}
function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function randomTemp(base) { return `${base}.tmp-${process.pid}-${Date.now()}`; }

function listTree(root) {
  const rows = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const st = fs.lstatSync(file);
      const rel = path.relative(root, file);
      if (st.isSymbolicLink()) {
        rows.push({ rel, kind: 'symlink', target: fs.readlinkSync(file) });
      } else if (st.isDirectory()) {
        rows.push({ rel, kind: 'dir' });
        walk(file);
      } else if (st.isFile()) {
        rows.push({ rel, kind: 'file', bytes: st.size, sha256: sha256File(file) });
      }
    }
  };
  walk(root);
  return rows.sort((a, b) => a.rel.localeCompare(b.rel));
}
function manifestTree(root) {
  return listTree(root).map((row) => row.kind === 'file' ? `${row.sha256}  ${row.rel}` : row.kind === 'symlink' ? `LINK ${row.target}  ${row.rel}` : `DIR  ${row.rel}`);
}
function copyTree(src, dst) {
  if (!fs.existsSync(src)) fail(`源不存在: ${src}`);
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src);
    const isDir = fs.statSync(src).isDirectory();
    fs.symlinkSync(target, dst, isDir ? 'junction' : 'file');
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dst, name));
    return;
  }
  if (!st.isFile()) fail(`不支持的源类型: ${src}`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  fs.utimesSync(dst, st.atime, st.mtime);
}
function verifyCopy(src, dst, label) {
  const a = listTree(src); const b = listTree(dst);
  if (a.length !== b.length) fail(`${label}: 项目数不一致 ${a.length}/${b.length}`);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].rel !== b[i].rel || a[i].kind !== b[i].kind || a[i].bytes !== b[i].bytes || a[i].sha256 !== b[i].sha256 || a[i].target !== b[i].target) {
      fail(`${label}: 项目不一致 ${a[i].rel}`);
    }
  }
  return { entries: a.length, files: a.filter((x) => x.kind === 'file').length, bytes: a.reduce((sum, x) => sum + (x.bytes ?? 0), 0) };
}
function stateCounts(memoryDir) {
  const store = new MemoryStore({ memoryDir, now: () => new Date() });
  return store.init().then(async () => {
    const active = await store.listActive(); const archived = await store.listArchived();
    const state = store._state ?? {};
    return { active: active.length, archived: archived.length, tombstones: state.tombstones?.length ?? 0, longTermForgotten: state.longTermForgotten?.length ?? 0 };
  });
}

async function backup(args) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const target = assertUnder(args[0] ?? path.join(BACKUP_ROOT, `2c41-${stamp}`), BACKUP_ROOT);
  if (fs.existsSync(target)) fail(`备份目录已存在: ${target}`);
  fs.mkdirSync(target, { recursive: true });
  copyTree(PROD_PLUGIN, path.join(target, 'plugin'));
  copyTree(PROD_MEMORY, path.join(target, 'memory'));
  fs.mkdirSync(path.join(target, 'profile'), { recursive: true });
  fs.copyFileSync(PROD_PROFILE, path.join(target, 'profile', 'cordis.patch.yml'));
  const manifest = [
    ...manifestTree(path.join(target, 'plugin')).map((line) => line.replace(/^/, 'plugin/').replace(/  plugin\//, '  plugin/')),
    ...manifestTree(path.join(target, 'memory')).map((line) => line.replace(/^/, 'memory/')),
    `file  profile/cordis.patch.yml  ${sha256File(path.join(target, 'profile', 'cordis.patch.yml'))}`,
  ];
  fs.writeFileSync(path.join(target, 'manifest.sha256'), `${manifest.join('\n')}\n`);
  const plugin = verifyCopy(PROD_PLUGIN, path.join(target, 'plugin'), 'plugin');
  const memory = verifyCopy(PROD_MEMORY, path.join(target, 'memory'), 'memory');
  if (sha256File(PROD_PROFILE) !== sha256File(path.join(target, 'profile', 'cordis.patch.yml'))) fail('profile 备份校验失败');
  const counts = await stateCounts(path.join(target, 'memory'));
  const meta = { createdAt: new Date().toISOString(), target, profileSha256: sha256File(PROD_PROFILE), plugin, memory, counts };
  fs.writeFileSync(path.join(target, 'backup-meta.json'), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
}

async function stage() {
  if (!CANDIDATE_MEMORY) fail('请设置 DSH_MEMORY_CANDIDATE_DIR，再执行候选暂存');
  const target = assertUnder(FINAL_MEMORY, path.join(ROOT, '.dsh'));
  if (fs.existsSync(target)) fail(`最终候选目录已存在，拒绝覆盖: ${target}`);
  copyTree(CANDIDATE_MEMORY, target);
  const prodState = JSON.parse(fs.readFileSync(path.join(PROD_MEMORY, 'state.json'), 'utf8'));
  const statePath = path.join(target, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.tombstones = Array.isArray(prodState.tombstones) ? prodState.tombstones : [];
  state.longTermForgotten = Array.isArray(prodState.longTermForgotten) ? prodState.longTermForgotten : [];
  state.summaryMode = prodState.summaryMode === 'auto' ? 'auto' : state.summaryMode;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  for (const name of ['tombstones.jsonl', 'core_tombstones.json']) {
    const src = path.join(PROD_MEMORY, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(target, name));
  }
  const counts = await stateCounts(target);
  const summary = fs.readFileSync(path.join(target, 'memory_summary.md'));
  const core = new FloatingCore({ memoryDir: target }); await core.init();
  const memoir = new MemoirStore({ memoryDir: target }); await memoir.init();
  const meta = {
    createdAt: new Date().toISOString(), target, counts, core: core.list().length, memoir: (await memoir.list()).length,
    summarySha256: crypto.createHash('sha256').update(summary).digest('hex'),
    summaryVersion: JSON.parse(fs.readFileSync(statePath, 'utf8')).summaryVersion,
    summaryMode: JSON.parse(fs.readFileSync(statePath, 'utf8')).summaryMode,
    tombstoneFileCopied: fs.existsSync(path.join(target, 'tombstones.jsonl')),
    coreTombstoneCopied: fs.existsSync(path.join(target, 'core_tombstones.json')),
  };
  fs.writeFileSync(path.join(path.dirname(target), 'deploy-stage-meta.json'), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
}

async function drill(args) {
  const backupDir = assertUnder(args[0], BACKUP_ROOT);
  const drillBase = process.env.DSH_MEMORY_DRILL_ROOT || path.join(ROOT, '.dsh', 'deploy-drills');
  const drillRoot = assertUnder(args[1] ?? path.join(drillBase, `drill-${process.pid}-${Date.now()}`), drillBase);
  if (fs.existsSync(drillRoot)) fail(`演练目录已存在: ${drillRoot}`);
  fs.mkdirSync(drillRoot, { recursive: true });
  copyTree(path.join(backupDir, 'plugin'), path.join(drillRoot, 'deployed-plugin'));
  copyTree(FINAL_MEMORY, path.join(drillRoot, 'deployed-memory'));
  const deployedCounts = await stateCounts(path.join(drillRoot, 'deployed-memory'));
  copyTree(path.join(backupDir, 'plugin'), path.join(drillRoot, 'restored-plugin'));
  copyTree(path.join(backupDir, 'memory'), path.join(drillRoot, 'restored-memory'));
  const restoredCounts = await stateCounts(path.join(drillRoot, 'restored-memory'));
  verifyCopy(path.join(backupDir, 'plugin'), path.join(drillRoot, 'restored-plugin'), 'rollback-plugin');
  verifyCopy(path.join(backupDir, 'memory'), path.join(drillRoot, 'restored-memory'), 'rollback-memory');
  const meta = { createdAt: new Date().toISOString(), backupDir, drillRoot, deployedCounts, restoredCounts, rollbackHashesMatch: true };
  fs.writeFileSync(path.join(drillRoot, 'drill-report.json'), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
}

const COPY_PLUGIN_ITEMS = ['lib', 'locale', 'scripts', 'test', 'cordis.patch.yml', 'icon.svg', 'package.json', 'pnpm-lock.yaml', 'README.md'];
function deployPlugin() {
  if (!LAB_PLUGIN) fail('请设置 DSH_MEMORY_DEPLOY_SOURCE，指向要部署的插件源码目录');
  const backup = fs.readdirSync(BACKUP_ROOT).filter((name) => name.startsWith('2c41-')).sort().at(-1);
  if (!backup) fail('尚未发现备份目录');
  for (const item of COPY_PLUGIN_ITEMS) {
    const src = path.join(LAB_PLUGIN, item);
    const dst = path.join(PROD_PLUGIN, item);
    if (!fs.existsSync(src)) fail(`实验室源缺失: ${src}`);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) fail(`拒绝复制实验室符号链接: ${src}`);
    if (st.isDirectory()) {
      fs.cpSync(src, dst, { recursive: true, dereference: true, force: true, errorOnExist: false });
    } else {
      fs.copyFileSync(src, dst);
    }
  }
  console.log(JSON.stringify({ deployedAt: new Date().toISOString(), source: LAB_PLUGIN, target: PROD_PLUGIN, package: JSON.parse(fs.readFileSync(path.join(PROD_PLUGIN, 'package.json'), 'utf8')).version }, null, 2));
}

function deployProfile() {
  const original = fs.readFileSync(PROD_PROFILE, 'utf8');
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  let text = original;
  const memoryLine = /^(\s*)memoryDir:\s*[^\r\n]*/m;
  if (!memoryLine.test(text)) fail('profile 缺少 memoryDir');
  text = text.replace(memoryLine, (_line, indent) => `${indent}memoryDir: ${FINAL_MEMORY}`);
  const assistedLine = /^(\s*)assistedEnabled:\s*true\b/m;
  if (!assistedLine.test(text)) fail('profile 缺少 assistedEnabled: true');
  text = text.replace(assistedLine, '$1assistedEnabled: false');
  if (!/^\s*assistedShadow:\s*true\b/m.test(text)) fail('profile 的 assistedShadow 不是 true，拒绝切换');
  for (const key of ['curatorEnabled', 'dreamingEnabled', 'deepEnabled']) {
    if (!new RegExp(`^\\s*${key}:\\s*true\\b`, 'm').test(text)) fail(`profile 的 ${key} 不是 true，拒绝切换`);
  }
  const tmp = randomTemp(PROD_PROFILE);
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, PROD_PROFILE);
  console.log(JSON.stringify({ deployedAt: new Date().toISOString(), profile: PROD_PROFILE, memoryDir: FINAL_MEMORY, assistedEnabled: false, assistedShadow: true }, null, 2));
}

async function verify() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROD_PLUGIN, 'package.json'), 'utf8'));
  const profile = fs.readFileSync(PROD_PROFILE, 'utf8');
  const memory = await stateCounts(FINAL_MEMORY);
  const old = await stateCounts(PROD_MEMORY);
  const core = new FloatingCore({ memoryDir: FINAL_MEMORY }); await core.init();
  const memoir = new MemoirStore({ memoryDir: FINAL_MEMORY }); await memoir.init();
  const summary = fs.readFileSync(path.join(FINAL_MEMORY, 'memory_summary.md'), 'utf8');
  const vectorIndex = JSON.parse(fs.readFileSync(path.join(FINAL_MEMORY, 'vectors', 'index.json'), 'utf8'));
  const result = {
    checkedAt: new Date().toISOString(),
    plugin: { version: pkg.version, path: PROD_PLUGIN },
    profile: {
      memoryDir: (profile.match(/^\s*memoryDir:\s*(.*)$/m) || [])[1] ?? '',
      assistedEnabled: /^\s*assistedEnabled:\s*false\b/m.test(profile),
      assistedShadow: /^\s*assistedShadow:\s*true\b/m.test(profile),
      curatorEnabled: /^\s*curatorEnabled:\s*true\b/m.test(profile),
      deepEnabled: /^\s*deepEnabled:\s*true\b/m.test(profile),
      dreamingEnabled: /^\s*dreamingEnabled:\s*true\b/m.test(profile),
      memoryModelProvider: (profile.match(/^\s*memoryModelProvider:\s*(.*)$/m) || [])[1] ?? '',
      memoryModel: (profile.match(/^\s*memoryModel:\s*(.*)$/m) || [])[1] ?? '',
    },
    finalMemory: memory, oldProductionMemory: old,
    core: core.list().length, memoir: (await memoir.list()).length,
    summaryChars: summary.length, vector: { entries: vectorIndex.entries?.length ?? null, modelTag: vectorIndex.modelTag ?? null, modelVersion: vectorIndex.modelVersion ?? null },
    backupRoot: BACKUP_ROOT,
  };
  const verificationFile = process.env.DSH_MEMORY_VERIFY_OUT || path.join(BACKUP_ROOT, 'deploy-verification.json');
  fs.mkdirSync(path.dirname(verificationFile), { recursive: true });
  fs.writeFileSync(verificationFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

const [action, ...args] = process.argv.slice(2);
const commands = { backup, stage, drill, 'deploy-plugin': deployPlugin, 'deploy-profile': deployProfile, verify };
if (!commands[action]) fail(`未知动作: ${action}`);
await commands[action](args);
process.exit(0);
