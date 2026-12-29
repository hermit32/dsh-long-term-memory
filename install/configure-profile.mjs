#!/usr/bin/env node
/**
 * 将 dsh-memory-feiyu 注册到 DSH profile，并在升级时保留已有配置与路径。
 *
 * YAML 处理：
 * - 使用 yaml 解析器的 Document/AST 识别并修改本插件条目，不执行任何自定义标签代码；
 * - 支持带引号的 id、id 行内注释、UTF-8 BOM、任意键顺序（name 在 id 前等）；
 * - 只修改 dsh-memory-feiyu 条目，其余插件的注释、格式、键顺序与值尽可能原样保留；
 * - 解析失败、出现重复条目、发现嵌套条目或无法安全处理的结构时停止，不追加新条目。
 *
 * 安全规则：
 * - 全新安装：使用完整默认模板；
 * - 升级/重装：保留已有配置与自定义参数，只补齐模板中缺失的新键；
 * - 工作区/记忆路径冲突：默认停止，`--keep-existing-paths` 保留原路径，
 *   `--confirm-overwrite` 在展示完整差异后按模板覆盖配置（可同时指定新路径）；
 * - 写入前在全新的备份目录创建完整备份（package.json / cordis.patch.yml / pnpm-lock.yaml）；
 * - 只有本次安装成功创建的完整备份才允许自动回滚；
 * - 恢复前先校验元数据、所属 profile、安装标识、备份文件完整性、全部 SHA-256 以及目标文件状态；
 * - 所有校验完成前不写入任何目标文件；备份不存在或恢复失败返回非零退出码；
 * - 不创建、迁移、合并、清空或删除任何记忆目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseDocument, isMap, isSeq, isScalar, visit } from 'yaml';

const PLUGIN_ID = 'dsh-memory-feiyu';
const profileFiles = ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml'];
const pathKeys = ['privateWorkspace', 'memoryDir', 'globalMemoryDir'];
const BACKUP_SCHEMA_VERSION = 2;
const BACKUP_DIR_NAME = '.memory-install-backups';

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? '') : fallback;
}
function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}
function die(message, code = 1) {
  console.error(message);
  process.exit(code);
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function sha256Buffer(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }
function sha256File(file) { return sha256Buffer(fs.readFileSync(file)); }
function canonicalPath(value) {
  const resolved = path.resolve(String(value));
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}
function comparablePath(value) {
  const canonical = canonicalPath(value);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}
function samePath(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return comparablePath(a) === comparablePath(b);
}
function atomicWriteText(file, content) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(temp, content, 'utf8');
  fs.renameSync(temp, file);
}
function atomicCopyFile(source, target) {
  const temp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.copyFileSync(source, temp);
  fs.renameSync(temp, target);
}
function fileState(file) {
  let stat;
  try { stat = fs.statSync(file); } catch (error) {
    if (error?.code === 'ENOENT') return { present: false, sha256: null, bytes: 0 };
    throw error;
  }
  if (!stat.isFile()) throw new Error(`目标不是普通文件: ${file}`);
  const data = fs.readFileSync(file);
  return { present: true, sha256: sha256Buffer(data), bytes: data.length };
}
function sameState(a, b) {
  if (!a || !b) return false;
  if (Boolean(a.present) !== Boolean(b.present)) return false;
  if (!a.present) return true;
  return String(a.sha256 ?? '') === String(b.sha256 ?? '');
}
function normalizeState(value) {
  if (!value || typeof value !== 'object') return null;
  return { present: value.present === true, sha256: value.present === true ? String(value.sha256 ?? '') : null };
}

/* ----------------------------- YAML 处理 ----------------------------- */

function parseProfileYaml(text, label) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  let doc;
  try {
    doc = parseDocument(body, { prettyErrors: true });
  } catch (error) {
    throw new Error(`${label} YAML 解析失败: ${String(error?.message ?? error)}`);
  }
  if (doc.errors.length > 0) {
    throw new Error(`${label} YAML 解析失败: ${String(doc.errors[0].message).split('\n')[0]}`);
  }
  const fatalWarnings = (doc.warnings ?? []).filter((warning) => !/^Unresolved tag: tag:yaml\.org,2002:js\b/.test(String(warning?.message ?? '')));
  if (fatalWarnings.length > 0) {
    throw new Error(`${label} YAML 解析存在未处理告警: ${String(fatalWarnings[0].message).split('\n')[0]}`);
  }
  if (doc.contents != null && !isSeq(doc.contents)) {
    throw new Error(`${label} 顶层必须是 YAML 列表`);
  }
  // 别名与合并键可能隐藏已有的插件 ID，不能据此判断是否需要新增条目。
  visit(doc, {
    Alias() { throw new Error(label + ' 含 YAML 别名，无法安全合并'); },
    Pair(_, pair) {
      if (isScalar(pair.key) && pair.key.value === '<<') throw new Error(label + ' 含 YAML 合并键，无法安全合并');
    },
  });
  return doc;
}

function isPluginMap(node) {
  if (!isMap(node)) return false;
  const idNode = node.get('id', true);
  return isScalar(idNode) && idNode.value === PLUGIN_ID;
}

function findPluginNodes(node, found) {
  if (!node || typeof node !== 'object') return;
  if (isMap(node)) {
    if (isPluginMap(node)) found.push(node);
    for (const pair of node.items) {
      findPluginNodes(pair.key, found);
      findPluginNodes(pair.value, found);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) findPluginNodes(item, found);
  }
}

function inspectPluginEntries(doc, label) {
  const topLevel = [];
  if (doc.contents && isSeq(doc.contents)) {
    for (const item of doc.contents.items) {
      if (isPluginMap(item)) topLevel.push(item);
    }
  }
  const all = [];
  findPluginNodes(doc.contents, all);
  if (all.length > topLevel.length) {
    throw new Error(`${label} 中存在嵌套的 ${PLUGIN_ID} 条目，拒绝继续（未修改任何文件）`);
  }
  if (topLevel.length > 1) {
    throw new Error(`${label} 中存在多个 ${PLUGIN_ID} 条目，拒绝继续（未修改任何文件）`);
  }
  return topLevel[0] ?? null;
}

function hasExplicitTag(node, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  if (typeof node.tag === 'string' && node.tag.length > 0) return true;
  if (isMap(node)) return node.items.some((pair) => hasExplicitTag(pair.key, seen) || hasExplicitTag(pair.value, seen));
  if (isSeq(node)) return node.items.some((item) => hasExplicitTag(item, seen));
  return false;
}

function readConfigEntries(configMap) {
  const entries = new Map();
  const order = [];
  const pairs = new Map();
  for (const pair of configMap.items) {
    const keyNode = pair.key;
    if (!isScalar(keyNode) || typeof keyNode.value !== 'string') {
      throw new Error('插件 config 含有非字符串键，拒绝继续');
    }
    const key = keyNode.value;
    if (pairs.has(key)) throw new Error(`插件 config 键重复: ${key}`);
    order.push(key);
    pairs.set(key, pair);
    if (isScalar(pair.value)) entries.set(key, pair.value.value);
    else entries.set(key, { __opaque: true });
  }
  return { entries, order, pairs };
}

function getPluginConfig(doc, item, label) {
  if (hasExplicitTag(item)) throw new Error(`${label} 的 ${PLUGIN_ID} 条目含自定义标签，无法安全处理，拒绝继续`);
  const configNode = item.get('config', true);
  if (configNode === undefined) return null;
  if (!isMap(configNode)) throw new Error(`${label} 的 ${PLUGIN_ID} config 不是 YAML 映射，无法安全处理，拒绝继续`);
  if (hasExplicitTag(configNode)) throw new Error(`${label} 的 ${PLUGIN_ID} config 含自定义标签，无法安全处理，拒绝继续`);
  return configNode;
}

function requireScalarValues(entries, keys, label) {
  for (const key of keys) {
    if (!entries.has(key)) continue;
    const value = entries.get(key);
    if (value && typeof value === 'object' && value.__opaque === true) {
      throw new Error(`${label} 的 ${key} 不是标量值，无法安全合并，拒绝继续`);
    }
  }
}

function serializeProfileYaml(doc, originalText) {
  let out = doc.toString();
  if (!out.endsWith('\n')) out += '\n';
  if (originalText.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  if (originalText.startsWith('\uFEFF')) out = `\uFEFF${out}`;
  return out;
}

function sameValue(a, b) {
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

/** 新增配置键时保持与原安装器一致的单引号字符串风格。 */
function createScalarNode(doc, value) {
  const node = doc.createNode(value);
  if (typeof value === 'string' && isScalar(node)) node.type = 'QUOTE_SINGLE';
  return node;
}

function buildConfigMap(doc, values, order) {
  const map = doc.createNode({});
  map.flow = false;
  for (const key of order) {
    if (!values.has(key)) continue;
    map.set(key, createScalarNode(doc, values.get(key)));
  }
  return map;
}

/* --------------------------- 备份与恢复 --------------------------- */

function defaultBackupDir(profileDir, installId) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  return path.join(profileDir, BACKUP_DIR_NAME, `${stamp}-${String(installId).slice(0, 8)}`);
}

function ensureFreshBackupDir(backupDir) {
  if (fs.existsSync(backupDir)) {
    throw new Error(`备份目录已存在，拒绝复用既有目录: ${backupDir}`);
  }
  fs.mkdirSync(path.dirname(backupDir), { recursive: true });
  fs.mkdirSync(backupDir);
}

function backupProfile(profileDir, backupDir, installId) {
  ensureFreshBackupDir(backupDir);
  const meta = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    complete: false,
    tool: `${PLUGIN_ID}-installer`,
    installId,
    createdAt: new Date().toISOString(),
    profileDir: canonicalPath(profileDir),
    files: {},
    allowedStates: {},
  };
  for (const name of profileFiles) {
    const source = path.join(profileDir, name);
    const target = path.join(backupDir, name);
    const state = fileState(source);
    meta.files[name] = state;
    meta.allowedStates[name] = [normalizeState(state)];
    if (state.present) {
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      const copied = fileState(target);
      if (!sameState(copied, state)) throw new Error(`备份文件复制校验失败: ${name}`);
    }
  }
  // meta.json 最后写入；没有完整 meta 的目录不构成可恢复备份。
  meta.complete = true;
  atomicWriteText(path.join(backupDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
}

function readBackupMeta(backupDir) {
  if (!fs.existsSync(backupDir) || !fs.statSync(backupDir).isDirectory()) {
    throw new Error(`备份目录不存在: ${backupDir}`);
  }
  const metaFile = path.join(backupDir, 'meta.json');
  if (!fs.existsSync(metaFile) || !fs.statSync(metaFile).isFile()) {
    throw new Error(`备份缺少 meta.json: ${backupDir}`);
  }
  let meta;
  try {
    meta = readJson(metaFile);
  } catch (error) {
    throw new Error(`备份 meta.json 无法解析: ${String(error?.message ?? error)}`);
  }
  if (meta?.schemaVersion !== BACKUP_SCHEMA_VERSION) throw new Error('备份元数据版本不受支持');
  if (meta.complete !== true) throw new Error('备份未完整创建（complete 不为 true），拒绝恢复');
  if (typeof meta.installId !== 'string' || meta.installId === '') throw new Error('备份缺少安装标识（installId）');
  if (meta.tool !== `${PLUGIN_ID}-installer`) throw new Error('备份来源标识不匹配');
  if (typeof meta.profileDir !== 'string' || meta.profileDir === '') throw new Error('备份缺少所属 profile');
  if (!meta.files || typeof meta.files !== 'object') throw new Error('备份缺少文件清单');
  if (!meta.allowedStates || typeof meta.allowedStates !== 'object') throw new Error('备份缺少允许状态记录');
  return meta;
}

function verifyBackupIntegrity(backupDir, meta) {
  const expectedEntries = new Set(['meta.json', ...profileFiles]);
  for (const entry of fs.readdirSync(backupDir)) {
    if (!expectedEntries.has(entry)) throw new Error(`备份目录含未知文件: ${entry}`);
  }
  for (const name of profileFiles) {
    const record = normalizeState(meta.files[name]);
    if (!record) throw new Error(`备份缺少文件记录: ${name}`);
    if (record.present) {
      if (!/^[0-9a-f]{64}$/.test(record.sha256)) throw new Error(`备份记录缺少有效 SHA-256: ${name}`);
      const source = path.join(backupDir, name);
      if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error(`备份文件缺失: ${name}`);
      if (sha256File(source) !== record.sha256) throw new Error(`备份文件 SHA-256 不一致: ${name}`);
    } else {
      if (record.sha256 !== null) throw new Error(`备份记录不一致: ${name}`);
      if (fs.existsSync(path.join(backupDir, name))) throw new Error(`备份不应包含文件: ${name}`);
    }
  }
}

function verifyBackupOwnership(profileDir, meta, expectedInstallId = '') {
  if (expectedInstallId && meta.installId !== expectedInstallId) {
    throw new Error('备份安装标识与本次安装不匹配，拒绝恢复');
  }
  if (comparablePath(meta.profileDir) !== comparablePath(profileDir)) {
    throw new Error('备份所属 profile 与目标 profile 不一致，拒绝恢复');
  }
}

function allowedStatesFor(meta, name) {
  const list = [];
  const original = normalizeState(meta.files[name]);
  if (original) list.push(original);
  for (const item of Array.isArray(meta.allowedStates?.[name]) ? meta.allowedStates[name] : []) {
    const state = normalizeState(item);
    if (state && !list.some((existing) => sameState(existing, state))) list.push(state);
  }
  return list;
}

function verifyTargetStates(profileDir, meta) {
  const mismatches = [];
  for (const name of profileFiles) {
    const target = path.join(profileDir, name);
    const current = normalizeState(fileState(target));
    const allowed = allowedStatesFor(meta, name);
    if (!allowed.some((state) => sameState(state, current))) mismatches.push(name);
  }
  if (mismatches.length > 0) {
    throw new Error(`目标文件在备份后被外部修改，停止恢复并保留备份: ${mismatches.join(', ')}`);
  }
}

function restoreProfile(profileDir, backupDir, options = {}) {
  const meta = readBackupMeta(backupDir);
  verifyBackupOwnership(profileDir, meta, options.expectedInstallId ?? '');
  verifyBackupIntegrity(backupDir, meta);
  verifyTargetStates(profileDir, meta);
  // 所有校验通过后才写入目标文件。
  for (const name of profileFiles) {
    const record = normalizeState(meta.files[name]);
    const target = path.join(profileDir, name);
    if (record.present) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      atomicCopyFile(path.join(backupDir, name), target);
    } else if (fs.existsSync(target)) {
      const stat = fs.lstatSync(target);
      if (stat.isDirectory()) throw new Error(`目标路径是目录，拒绝删除: ${target}`);
      fs.rmSync(target, { force: true });
    }
  }
  for (const name of profileFiles) {
    const record = normalizeState(meta.files[name]);
    const restored = normalizeState(fileState(path.join(profileDir, name)));
    if (!sameState(record, restored)) throw new Error(`恢复后校验失败: ${name}`);
  }
  return { restored: true, files: meta.files, installedAt: meta.createdAt, installId: meta.installId };
}

function recordInstallState(profileDir, backupDir, installId) {
  if (!installId) throw new Error('记录安装状态缺少 installId');
  const meta = readBackupMeta(backupDir);
  verifyBackupOwnership(profileDir, meta, installId);
  verifyBackupIntegrity(backupDir, meta);
  // 配置目标在写入前已确定。只有 pnpm 生成的锁文件允许新增状态。
  const name = 'pnpm-lock.yaml';
  const file = path.join(profileDir, name);
  const current = normalizeState(fileState(file));
  if (!allowedStatesFor(meta, name).some(state => sameState(state, current))) {
    if (!hasFlag('pnpm-finished') || !current.present || meta.lockRecorded) {
      throw new Error('锁文件被外部修改，停止登记');
    }
    const lock = parseDocument(fs.readFileSync(file, 'utf8'));
    const expected = readJson(path.join(profileDir, 'package.json')).dependencies?.[PLUGIN_ID];
    if (lock.errors.length || lock.warnings.length || !expected?.startsWith('link:') ||
        lock.getIn(['importers', '.', 'dependencies', PLUGIN_ID, 'specifier']) !== expected) {
      throw new Error('无法验证 pnpm 锁文件与本次安装一致，停止登记');
    }
    meta.allowedStates[name].push(current);
  }
  verifyTargetStates(profileDir, meta);
  meta.lockRecorded = true;
  atomicWriteText(path.join(backupDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return { recorded: true, installId, allowedStates: meta.allowedStates };
}

/* ------------------------------ 工具函数 ------------------------------ */

function yamlSingle(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}
function formatScalar(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return yamlSingle(value);
}
function configDiff(before, after) {
  const keys = [...new Set([...before.keys(), ...after.keys()])];
  const out = [];
  for (const key of keys) {
    const had = before.has(key);
    const has = after.has(key);
    if (!had && has) out.push({ key, action: 'add', before: undefined, after: after.get(key) });
    else if (had && !has) out.push({ key, action: 'remove', before: before.get(key), after: undefined });
    else if (!sameValue(before.get(key), after.get(key))) out.push({ key, action: 'change', before: before.get(key), after: after.get(key) });
  }
  return out;
}
function printDiff(title, diff) {
  if (diff.length === 0) { console.error(`${title}: 无差异`); return; }
  console.error(`${title}（${diff.length} 项）:`);
  for (const item of diff) {
    if (item.action === 'add') console.error(`  + ${item.key}: ${JSON.stringify(item.after)}`);
    else if (item.action === 'remove') console.error(`  - ${item.key}: ${JSON.stringify(item.before)}`);
    else console.error(`  ~ ${item.key}: ${JSON.stringify(item.before)} -> ${JSON.stringify(item.after)}`);
  }
}

/* -------------------------------- 主流程 -------------------------------- */

const mode = hasFlag('restore') ? 'restore' : hasFlag('record-state') ? 'record-state' : 'configure';
const profileDirArg = arg('profile-dir');
const backupDirArg = arg('backup-dir');
if (!profileDirArg) die('缺少 --profile-dir');
const profileDir = path.resolve(profileDirArg);
if (!fs.existsSync(profileDir)) die(`profile 目录不存在（请先用 DSH 初始化 profile）: ${profileDir}`);

if (mode === 'restore') {
  if (!backupDirArg) die('恢复模式缺少 --backup-dir');
  try {
    const result = restoreProfile(profileDir, path.resolve(backupDirArg), { expectedInstallId: arg('install-id') });
    console.log(JSON.stringify({ ok: true, mode: 'restore', ...result }, null, 2));
    process.exit(0);
  } catch (error) {
    console.error(`profile 恢复失败: ${String(error?.message ?? error)}`);
    process.exit(1);
  }
}

if (mode === 'record-state') {
  if (!backupDirArg) die('record-state 缺少 --backup-dir');
  try {
    const result = recordInstallState(profileDir, path.resolve(backupDirArg), arg('install-id'));
    console.log(JSON.stringify({ ok: true, mode: 'record-state', ...result }, null, 2));
    process.exit(0);
  } catch (error) {
    console.error(`记录安装状态失败: ${String(error?.message ?? error)}`);
    process.exit(1);
  }
}

const pluginDirArg = arg('plugin-dir');
const pluginDir = pluginDirArg ? path.resolve(pluginDirArg) : '';
const templateFile = arg('template') || path.join(path.dirname(fileURLToPath(import.meta.url)), 'config.template.yml');
if (!pluginDir) die('缺少 --plugin-dir');
if (!fs.existsSync(pluginDir)) die(`插件目录不存在: ${pluginDir}`);
if (!fs.existsSync(templateFile)) die(`配置模板不存在: ${templateFile}`);
const packageFile = path.join(profileDir, 'package.json');
const patchFile = path.join(profileDir, 'cordis.patch.yml');
if (!fs.existsSync(packageFile)) die(`profile 缺少 package.json: ${packageFile}`);
const packageBeforeText = fs.readFileSync(packageFile, 'utf8');
let packageBefore;
try { packageBefore = JSON.parse(packageBeforeText); } catch (error) { die(`package.json 解析失败: ${String(error?.message ?? error)}`); }
const patchFileExisted = fs.existsSync(patchFile);
const patchBefore = patchFileExisted ? fs.readFileSync(patchFile, 'utf8') : '';

const templateText = fs.readFileSync(templateFile, 'utf8');
let templateDoc;
let existingDoc;
try {
  templateDoc = parseProfileYaml(templateText, '配置模板');
  existingDoc = parseProfileYaml(patchBefore, 'profile cordis.patch.yml');
} catch (error) {
  die(`配置解析失败（未修改任何文件）: ${String(error?.message ?? error)}`);
}
let templateItem;
let existingItem;
try {
  templateItem = inspectPluginEntries(templateDoc, '配置模板');
  existingItem = inspectPluginEntries(existingDoc, 'profile cordis.patch.yml');
} catch (error) {
  die(`配置解析失败（未修改任何文件）: ${String(error?.message ?? error)}`);
}
if (!templateItem) die('配置模板缺少 dsh-memory-feiyu 条目（未修改任何文件）');
let templateConfigMap;
let templateInfo;
try {
  templateConfigMap = getPluginConfig(templateDoc, templateItem, '配置模板');
  if (!templateConfigMap) die('配置模板的 dsh-memory-feiyu 缺少 config（未修改任何文件）');
  templateInfo = readConfigEntries(templateConfigMap);
} catch (error) {
  die(`配置模板解析失败（未修改任何文件）: ${String(error?.message ?? error)}`);
}
for (const key of ['privateWorkspace', 'memoryDir', 'globalMemoryDir']) {
  if (!templateInfo.entries.has(key)) die(`配置模板缺少 ${key}（未修改任何文件）`);
}
const templateOrder = templateInfo.order;
const templateValues = templateInfo.entries;
const templateKeys = new Set(templateOrder);
const requiredKeys = new Set([...templateOrder, ...pathKeys]);

let existingConfigMap = null;
let existingInfo = { entries: new Map(), order: [], pairs: new Map() };
if (existingItem) {
  try {
    existingConfigMap = getPluginConfig(existingDoc, existingItem, 'profile cordis.patch.yml');
    if (existingConfigMap) existingInfo = readConfigEntries(existingConfigMap);
    requireScalarValues(existingInfo.entries, requiredKeys, 'profile cordis.patch.yml');
  } catch (error) {
    die(`profile 配置无法安全解析（未修改任何文件）: ${String(error?.message ?? error)}`);
  }
}
const hasExistingPlugin = Boolean(existingItem);
const existingValues = new Map();
for (const key of requiredKeys) {
  if (existingInfo.entries.has(key) && !(existingInfo.entries.get(key) && typeof existingInfo.entries.get(key) === 'object' && existingInfo.entries.get(key).__opaque === true)) {
    existingValues.set(key, existingInfo.entries.get(key));
  }
}
const existingPaths = {
  privateWorkspace: typeof existingValues.get('privateWorkspace') === 'string' ? existingValues.get('privateWorkspace') : '',
  memoryDir: typeof existingValues.get('memoryDir') === 'string' ? existingValues.get('memoryDir') : '',
  globalMemoryDir: typeof existingValues.get('globalMemoryDir') === 'string' ? existingValues.get('globalMemoryDir') : '',
};

const requestedWorkspaceRaw = arg('workspace');
const requestedMemoryDirRaw = arg('memory-dir');
const requestedGlobalDirRaw = arg('global-memory-dir');
const requestedWorkspace = requestedWorkspaceRaw ? path.resolve(requestedWorkspaceRaw) : '';
const requestedMemoryDir = requestedMemoryDirRaw ? path.resolve(requestedMemoryDirRaw) : '';
const requestedGlobalDir = requestedGlobalDirRaw ? path.resolve(requestedGlobalDirRaw) : '';
const confirmOverwrite = hasFlag('confirm-overwrite');
const keepExistingPaths = hasFlag('keep-existing-paths');

const pathConflicts = [];
if (hasExistingPlugin) {
  if (requestedWorkspace && existingPaths.privateWorkspace && !samePath(requestedWorkspace, existingPaths.privateWorkspace)) {
    pathConflicts.push({ key: 'privateWorkspace', existing: existingPaths.privateWorkspace, requested: requestedWorkspace });
  }
  if (requestedMemoryDir && existingPaths.memoryDir && !samePath(requestedMemoryDir, existingPaths.memoryDir)) {
    pathConflicts.push({ key: 'memoryDir', existing: existingPaths.memoryDir, requested: requestedMemoryDir });
  }
  if (requestedGlobalDir && !samePath(requestedGlobalDir, existingPaths.globalMemoryDir)) {
    pathConflicts.push({ key: 'globalMemoryDir', existing: existingPaths.globalMemoryDir, requested: requestedGlobalDir });
  }
}
if (pathConflicts.length > 0 && !keepExistingPaths && !confirmOverwrite) {
  console.error('检测到已有配置的工作区/记忆路径冲突，已停止，未修改任何文件。');
  for (const item of pathConflicts) {
    console.error(`- ${item.key}: 现有 ${JSON.stringify(item.existing)} / 请求 ${JSON.stringify(item.requested)}`);
  }
  console.error('请选择其一后重新运行：');
  console.error('  1) 加 --keep-existing-paths：保留现有路径，继续补齐缺失配置；');
  console.error('  2) 加 --confirm-overwrite 并显式指定新的 --workspace / --memory-dir（如需一并更换 global 路径也请显式指定）：按完整模板覆盖插件配置。');
  console.error('安装器不会迁移、合并、清空或删除任何已有记忆。');
  process.exit(2);
}

const targetValues = new Map(templateValues);
if (hasExistingPlugin && !confirmOverwrite) {
  for (const key of requiredKeys) if (existingValues.has(key)) targetValues.set(key, existingValues.get(key));
}

let targetWorkspace = hasExistingPlugin ? existingPaths.privateWorkspace : '';
let targetMemoryDir = hasExistingPlugin ? existingPaths.memoryDir : '';
let targetGlobalDir = hasExistingPlugin ? existingPaths.globalMemoryDir : '';
if (!hasExistingPlugin) {
  if (!requestedWorkspace) die('全新安装缺少 --workspace（未修改任何文件）');
  targetWorkspace = requestedWorkspace;
  targetMemoryDir = requestedMemoryDir || path.join(targetWorkspace, '.dsh', 'memories-feiyu');
  targetGlobalDir = requestedGlobalDir || path.join(targetMemoryDir, 'global');
} else if (keepExistingPaths) {
  if (!targetWorkspace) targetWorkspace = requestedWorkspace;
  if (!targetMemoryDir) targetMemoryDir = requestedMemoryDir || (targetWorkspace ? path.join(targetWorkspace, '.dsh', 'memories-feiyu') : '');
  if (!targetGlobalDir && requestedGlobalDir) targetGlobalDir = requestedGlobalDir;
} else if (confirmOverwrite) {
  if (requestedWorkspace) {
    const workspaceChanged = !samePath(requestedWorkspace, existingPaths.privateWorkspace);
    if (workspaceChanged && !requestedMemoryDir) {
      die('工作区路径发生变化，但未显式指定新的 --memory-dir。已停止，未修改任何文件；安装器不会自动迁移记忆。');
    }
    targetWorkspace = requestedWorkspace;
  }
  if (requestedMemoryDir) targetMemoryDir = requestedMemoryDir;
  if (requestedGlobalDir) targetGlobalDir = requestedGlobalDir;
} else {
  targetWorkspace = targetWorkspace || requestedWorkspace;
  targetMemoryDir = targetMemoryDir || requestedMemoryDir || (targetWorkspace ? path.join(targetWorkspace, '.dsh', 'memories-feiyu') : '');
  if (!targetGlobalDir && requestedGlobalDir) targetGlobalDir = requestedGlobalDir;
}
if (!targetWorkspace || !targetMemoryDir) die('无法确定 privateWorkspace / memoryDir（未修改任何文件）');
targetValues.set('privateWorkspace', targetWorkspace);
targetValues.set('memoryDir', targetMemoryDir);
targetValues.set('globalMemoryDir', targetGlobalDir);

const configChanges = configDiff(existingValues, targetValues);
if (confirmOverwrite && configChanges.length > 0) printDiff('配置覆盖差异', configChanges);
else if (configChanges.length > 0) {
  const added = configChanges.filter((item) => item.action === 'add');
  if (added.length > 0) console.error(`补齐缺失配置键（${added.length}）: ${added.map((item) => item.key).join(', ')}`);
}

let packageChanged = false;
let pkg = packageBefore;
try {
  pkg = JSON.parse(packageBeforeText);
  pkg.dependencies = pkg.dependencies ?? {};
  const dependencyBefore = pkg.dependencies[PLUGIN_ID];
  const dependencyAfter = `link:${pluginDir.replace(/\\/g, '/')}`;
  pkg.dependencies[PLUGIN_ID] = dependencyAfter;
  pkg.dsh = pkg.dsh ?? {};
  pkg.dsh.profile = pkg.dsh.profile ?? {};
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  const bundleAdded = !pkg.dsh.profile.bundles.includes(PLUGIN_ID);
  if (bundleAdded) pkg.dsh.profile.bundles.push(PLUGIN_ID);
  packageChanged = JSON.stringify(pkg) !== JSON.stringify(packageBefore);
} catch (error) {
  die(`package.json 处理失败（未修改任何文件）: ${String(error?.message ?? error)}`);
}

const needsNewPlugin = !existingItem;
const needsConfigCreation = hasExistingPlugin && !existingConfigMap;
let patchChanged = needsNewPlugin || needsConfigCreation || configChanges.length > 0;
let patchAfter = patchBefore;
if (patchChanged) {
  try {
    if (needsNewPlugin) {
      if (!existingDoc.contents) existingDoc.contents = existingDoc.createNode([]);
      if (!isSeq(existingDoc.contents)) throw new Error('profile cordis.patch.yml 顶层不是 YAML 列表');
      if (existingDoc.contents.flow) existingDoc.contents.flow = false;
      const itemNode = existingDoc.createNode({ id: PLUGIN_ID, name: PLUGIN_ID });
      itemNode.set('config', buildConfigMap(existingDoc, targetValues, templateOrder));
      existingDoc.contents.items.push(itemNode);
    } else if (needsConfigCreation) {
      existingItem.set('config', buildConfigMap(existingDoc, targetValues, templateOrder));
    } else {
      for (const key of existingInfo.order) {
        if (!targetValues.has(key)) continue;
        const pair = existingInfo.pairs.get(key);
        if (!pair || !isScalar(pair.value)) continue;
        const next = targetValues.get(key);
        if (!sameValue(existingInfo.entries.get(key), next)) pair.value.value = next;
      }
      for (const key of templateOrder) {
        if (existingInfo.pairs.has(key)) continue;
        if (!targetValues.has(key)) continue;
        existingConfigMap.set(key, createScalarNode(existingDoc, targetValues.get(key)));
      }
    }
    patchAfter = serializeProfileYaml(existingDoc, patchBefore);
    if (patchAfter === patchBefore) patchChanged = false;
  } catch (error) {
    die(`不能安全写入 profile 配置（未修改任何文件）: ${String(error?.message ?? error)}`);
  }
}

const installId = arg('install-id') || crypto.randomUUID();
const backupDir = backupDirArg ? path.resolve(backupDirArg) : defaultBackupDir(profileDir, installId);
let backupComplete = false;
let result;
try {
  backupProfile(profileDir, backupDir, installId);
  backupComplete = true;
  // 先登记本次安装将写入的状态，再执行写入；这样写入中断或后续安装失败时都可正确回滚。
  if (packageChanged || patchChanged) {
    const metaPath = path.join(backupDir, 'meta.json');
    const meta = readBackupMeta(backupDir);
    if (packageChanged) {
      const currentState = { present: true, sha256: sha256Buffer(Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`, 'utf8')) };
      meta.allowedStates['package.json'] = [...meta.allowedStates['package.json'], currentState];
    }
    if (patchChanged) {
      const currentState = { present: true, sha256: sha256Buffer(Buffer.from(patchAfter, 'utf8')) };
      meta.allowedStates['cordis.patch.yml'] = [...meta.allowedStates['cordis.patch.yml'], currentState];
    }
    atomicWriteText(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  }
  if (packageChanged) atomicWriteText(packageFile, `${JSON.stringify(pkg, null, 2)}\n`);
  if (patchChanged) atomicWriteText(patchFile, patchAfter);
  result = {
    ok: true,
    mode: hasExistingPlugin ? 'upgrade' : 'fresh',
    changed: packageChanged || patchChanged,
    changedFiles: [packageChanged ? 'package.json' : null, patchChanged ? 'cordis.patch.yml' : null].filter(Boolean),
    backupDir,
    installId,
    paths: { privateWorkspace: targetWorkspace, memoryDir: targetMemoryDir, globalMemoryDir: targetGlobalDir },
    configChangedKeys: configChanges.map((item) => item.key),
    dependency: { before: packageBefore?.dependencies?.[PLUGIN_ID] ?? null, after: pkg.dependencies?.[PLUGIN_ID] ?? null, changed: packageBefore?.dependencies?.[PLUGIN_ID] !== pkg.dependencies?.[PLUGIN_ID] },
    bundleAdded: !(Array.isArray(packageBefore?.dsh?.profile?.bundles) && packageBefore.dsh.profile.bundles.includes(PLUGIN_ID)),
    preservedExistingValues: hasExistingPlugin && !confirmOverwrite,
  };
} catch (error) {
  if (backupComplete) {
    try {
      restoreProfile(profileDir, backupDir, { expectedInstallId: installId });
      die(`写入 profile 失败，已恢复原配置: ${String(error?.message ?? error)}`);
    } catch (restoreError) {
      die(`写入 profile 失败，且自动恢复失败: ${String(error?.message ?? error)}；恢复错误: ${String(restoreError?.message ?? restoreError)}`);
    }
  } else {
    die(`备份创建失败，未修改任何文件且未执行恢复: ${String(error?.message ?? error)}`);
  }
}
console.log(JSON.stringify(result, null, 2));
