import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseDocument, isMap, isSeq } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONFIGURE = path.join(ROOT, 'install', 'configure-profile.mjs');
const TEMPLATE = path.join(ROOT, 'install', 'config.template.yml');
const PLUGIN_ID = 'dsh-memory-feiyu';

function tempProfile(t, patch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-yaml-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-yaml-test',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch);
  return { dir, profileDir };
}
function fillTemplate(workspace, memoryDir, globalDir) {
  return fs.readFileSync(TEMPLATE, 'utf8')
    .replaceAll('{{PRIVATE_WORKSPACE}}', workspace.replaceAll("'", "''"))
    .replaceAll('{{MEMORY_DIR}}', memoryDir.replaceAll("'", "''"))
    .replaceAll('{{GLOBAL_MEMORY_DIR}}', globalDir.replaceAll("'", "''"));
}
function shaFile(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function runConfigure(profileDir, extra = []) {
  return spawnSync(process.execPath, [CONFIGURE, '--profile-dir', profileDir, '--plugin-dir', ROOT, ...extra], { encoding: 'utf8' });
}
function readPatch(profileDir) {
  return fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
}
function pluginItems(text) {
  const doc = parseDocument(text.startsWith('\uFEFF') ? text.slice(1) : text);
  assert.equal(doc.errors.length, 0, doc.errors.map((e) => e.message).join('\n'));
  if (!doc.contents || !isSeq(doc.contents)) return [];
  return doc.contents.items.filter((item) => isMap(item) && item.get('id') === PLUGIN_ID);
}
function configOf(item) {
  const config = item.get('config', true);
  return config && isMap(config) ? config.toJSON() : null;
}

const WORKSPACE = 'C:\\memory-workspace-a';
const MEMORY = 'C:\\memory-workspace-a\\.dsh\\memories-feiyu';
const GLOBAL = 'C:\\memory-workspace-a\\.dsh\\memories-feiyu\\global';

function basePatch() {
  return fillTemplate(WORKSPACE, MEMORY, GLOBAL)
    .replace(/^\s*historyRebuildDir:.*\r?\n/m, '')
    .replace('curatorThresholdTurns: 20', 'curatorThresholdTurns: 77 # user tuned')
    + '- id: other-plugin\n  name: other-plugin\n  disabled: !!js process.platform === "win32"\n  config:\n    foo: bar # keep other comment\n';
}
function transformId(text, mode) {
  if (mode === 'double') return text.replace('- id: dsh-memory-feiyu', '- id: "dsh-memory-feiyu"');
  if (mode === 'single-inline') {
    return text.replace('- id: dsh-memory-feiyu\n  name: dsh-memory-feiyu', "- name: dsh-memory-feiyu\n  id: 'dsh-memory-feiyu' # id inline comment");
  }
  if (mode === 'name-first-bom') {
    return `\uFEFF${text.replace('- id: dsh-memory-feiyu\n  name: dsh-memory-feiyu', '- name: dsh-memory-feiyu\n  id: dsh-memory-feiyu # id inline comment')}`;
  }
  if (mode === 'inline') return text.replace('- id: dsh-memory-feiyu', '- id: dsh-memory-feiyu # id inline comment');
  return text;
}

test('YAML：引号 id / 行内注释 / BOM / name 在 id 前 都能识别并避免重复注册', (t) => {
  for (const mode of ['double', 'single-inline', 'name-first-bom', 'inline']) {
    const patch = transformId(basePatch(), mode);
    const { profileDir } = tempProfile(t, patch);
    const result = runConfigure(profileDir);
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
    const after = readPatch(profileDir);
    const items = pluginItems(after);
    assert.equal(items.length, 1, `${mode}: 应只有一个本插件条目`);
    const config = configOf(items[0]);
    assert.equal(config.curatorThresholdTurns, 77, `${mode}: 用户自定义值应保留`);
    assert.equal(config.historyRebuildDir, '', `${mode}: 缺失的新键应补齐`);
    assert.equal(config.privateWorkspace, WORKSPACE, `${mode}: 路径应保留`);
    assert.ok(after.includes('other-plugin'), `${mode}: 其他插件应保留`);
    assert.ok(after.includes('!!js process.platform === "win32"'), `${mode}: 其他插件 !!js 应原样保留`);
    assert.ok(after.includes('# keep other comment'), `${mode}: 其他插件注释应保留`);
    assert.ok(after.includes('# user tuned'), `${mode}: 用户行内注释应保留`);
    if (mode === 'name-first-bom') assert.equal(after.startsWith('\uFEFF'), true, 'BOM 应保留');
    if (mode !== 'double') assert.ok(after.includes('# id inline comment'), `${mode}: id 行内注释应保留`);
  }
});

test('YAML：解析失败、重复条目、嵌套条目、custom tag 均停止且不写文件', (t) => {
  const cases = [
    ['alias id', '- id: other\n  label: &pid dsh-memory-feiyu\n- id: *pid\n  config: {}\n'],
    ['merged id', '- <<: {id: dsh-memory-feiyu}\n  config: {}\n'],
    ['malformed YAML', 'this is not: [valid\n'],
    ['duplicate plugin entries', `${basePatch()}- id: dsh-memory-feiyu\n  name: dsh-memory-feiyu\n  config:\n    curatorThresholdTurns: 5\n`],
    ['nested plugin entry', `- insert:\n    - id: dsh-memory-feiyu\n      name: dsh-memory-feiyu\n      config:\n        privateWorkspace: '${WORKSPACE.replaceAll("'", "''")}'\n`],
    ['custom tag inside plugin', `- id: dsh-memory-feiyu\n  name: dsh-memory-feiyu\n  config:\n    privateWorkspace: '${WORKSPACE.replaceAll("'", "''")}'\n    memoryDir: '${MEMORY.replaceAll("'", "''")}'\n    globalMemoryDir: '${GLOBAL.replaceAll("'", "''")}'\n    bad: !!js 1 + 1\n`],
  ];
  for (const [label, patch] of cases) {
    const { profileDir } = tempProfile(t, patch);
    const before = shaFile(path.join(profileDir, 'cordis.patch.yml'));
    const result = runConfigure(profileDir);
    assert.notEqual(result.status, 0, `${label} 应失败`);
    assert.equal(shaFile(path.join(profileDir, 'cordis.patch.yml')), before, `${label} 不得改写文件`);
    assert.match(result.stderr + result.stdout, /解析|重复|嵌套|安全|标签/, `${label} 应给出原因`);
  }
});

test('YAML：仅含其他插件时插入本插件，并保留其他插件内容与注释', (t) => {
  const patch = '# header comment\n- id: other-plugin\n  name: other-plugin\n  disabled: !!js process.platform === "win32"\n  config:\n    foo: bar # other comment\n';
  const { profileDir } = tempProfile(t, patch);
  const result = runConfigure(profileDir, ['--workspace', path.resolve(WORKSPACE)]);
  assert.equal(result.status, 0, result.stderr);
  const after = readPatch(profileDir);
  assert.ok(after.includes('# header comment'), '文件头注释应保留');
  assert.ok(after.includes('# other comment'), '其他插件注释应保留');
  assert.ok(after.includes('!!js process.platform === "win32"'), '其他插件 !!js 应保留');
  assert.ok(after.includes('foo: bar'), '其他插件值应保留');
  const items = pluginItems(after);
  assert.equal(items.length, 1);
  assert.equal(configOf(items[0]).privateWorkspace, path.resolve(WORKSPACE));
});
