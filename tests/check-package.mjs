#!/usr/bin/env node
/** 发布包完整性检查（不联网、不启动模型、不执行维护脚本）。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '.');
const releaseMode = process.argv.includes('--release');
const problems = [];
const checks = [];
function check(name, condition, detail = '') {
  checks.push({ name, ok: Boolean(condition), detail });
  if (!condition) problems.push(`${name}${detail ? `: ${detail}` : ''}`);
}
function readJson(rel) { return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')); }
function exists(rel) { return fs.existsSync(path.join(root, rel)); }
function filesUnder(rel) {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out;
}

const pkg = readJson('package.json');
check('package name', pkg.name === 'dsh-memory-feiyu', pkg.name);
check('release version', pkg.version === '2.4.0', pkg.version);
check('license is MIT', pkg.license === 'MIT', String(pkg.license));
check('no private npm flag', pkg.private !== true);
check('ESM', pkg.type === 'module');
check('Node engine >=22', pkg.engines?.['node'] === '>=22', JSON.stringify(pkg.engines));
check('dsh bundle patch', pkg.dsh?.bundle?.patch === './cordis.patch.yml');
check('exports host/client', pkg.exports?.['.'] === './lib/index.js' && pkg.exports?.['./client'] === './lib/client.js');
check('schemastery dependency', pkg.dependencies?.['@deepseek-ai/schemastery'] === '3.19.0');
check('yaml dependency pinned', pkg.dependencies?.yaml === '2.9.1', String(pkg.dependencies?.yaml));
check('pnpm lockfile exists', exists('pnpm-lock.yaml'));
const lock = exists('pnpm-lock.yaml') ? fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8') : '';
check('lockfile pins schemastery', /\@deepseek-ai\/schemastery@3\.19\.0/.test(lock));
check('lockfile pins yaml', /yaml@2\.9\.1/.test(lock));

for (const file of [
  'LICENSE', 'README.md', 'ARCHITECTURE.md', 'INSTALL.md', 'INSTALL_FOR_DSH.md',
  'DISASTER_RECOVERY.md', 'CHANGELOG.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md',
  'UPSTREAM_LICENSE_NOTICE.md', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json',
  'lib/index.js', 'lib/client.js', 'lib/embedding/client.js', 'lib/rebuild-core.js',
  'install/install.ps1', 'install/install-embedding.ps1', 'install/configure-profile.mjs',
  'install/verify-embedding.mjs', 'install/embedding/embed_worker.py', 'install/config.template.yml',
  'install/model-manifest.json', 'install/runtime-manifest.json', 'install/wheel-manifest.json',
  'install/requirements-embedding.txt', 'install/requirements-embedding.txt',
  'tests/privacy-scan.mjs', 'examples/AGENTS.example.md', 'examples/PERSONA.example.md',
]) check(`file ${file}`, exists(file));

const cordis = exists('cordis.patch.yml') ? fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8') : '';
const template = exists('install/config.template.yml') ? fs.readFileSync(path.join(root, 'install/config.template.yml'), 'utf8') : '';
for (const needle of [
  "privateWorkspace: 'C:\\memory-workspace'",
  "memoryDir: 'C:\\memory-workspace\\.dsh\\memories-feiyu'",
  'curatorEnabled: true', 'longTermMode: apply', 'dreamingEnabled: true', 'deepEnabled: true',
  'retrievalEnabled: true', 'embeddingEnabled: true', 'assistedEnabled: false', 'assistedShadow: true',
  'assistedTriggerMode: always', 'assistedProvider: deepseek-account', 'memoryModelProvider: deepseek-account',
  'memoryModel: deepseek-flash',
]) check(`cordis config ${needle}`, cordis.includes(needle));
for (const token of ['{{PRIVATE_WORKSPACE}}', '{{MEMORY_DIR}}', '{{GLOBAL_MEMORY_DIR}}']) {
  check(`template placeholder ${token}`, template.includes(token));
}
check('template has same config count as bundle', (template.match(/^    [A-Za-z0-9_]+:/gm) ?? []).length === (cordis.match(/^        [A-Za-z0-9_]+:/gm) ?? []).length);

const model = readJson('install/model-manifest.json');
check('model revision pinned', /^[0-9a-f]{40}$/.test(model.revision));
check('model dir', model.installDir === 'models/embedding/bge-m3-onnx-int8');
check('model files', Array.isArray(model.files) && model.files.length === 5 && model.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && Number.isInteger(f.bytes) && /^https:\/\//.test(f.url)));
check('model includes onnx + tokenizer', ['model_int8.onnx', 'tokenizer.json'].every((name) => model.files.some((f) => f.path === name)));
const runtime = readJson('install/runtime-manifest.json');
check('python runtime pinned', runtime.python?.version === '3.12.8' && /^[0-9a-f]{64}$/.test(runtime.python?.sha256 || ''));
check('pip pinned', runtime.pip?.version === '26.3.1' && /^[0-9a-f]{64}$/.test(runtime.pip?.sha256 || ''));
const wheels = readJson('install/wheel-manifest.json');
check('wheel manifest entries', Array.isArray(wheels) && wheels.length === 25 && wheels.every((w) => /^[0-9a-f]{64}$/.test(w.sha256) && w.bytes > 0 && w.filename));
const req = exists('install/requirements-embedding.txt') ? fs.readFileSync(path.join(root, 'install/requirements-embedding.txt'), 'utf8') : '';
const reqLines = req.split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
check('requirements count', reqLines.length === 24, String(reqLines.length));
check('requirements hashes', reqLines.every((line) => /==[^\s]+ --hash=sha256:[0-9a-f]{64}$/.test(line)));

const requiredSource = [
  'lib/activity.js', 'lib/assisted-retrieval.js', 'lib/channel-guard.js', 'lib/client.js', 'lib/config.js',
  'lib/core.js', 'lib/curator.js', 'lib/deepmem.js', 'lib/dreaming.js', 'lib/feiyu.js', 'lib/index.js',
  'lib/injection.js', 'lib/lifecycle.js', 'lib/long-term.js', 'lib/memoir.js', 'lib/rebuild-core.js',
  'lib/retrieval-log.js', 'lib/retrieval.js', 'lib/search.js', 'lib/store.js', 'lib/summary.js',
  'lib/taxonomy.js', 'lib/text.js', 'lib/unified.js', 'lib/usage.js', 'lib/embedding/client.js',
  'lib/embedding/fusion.js', 'lib/embedding/index-store.js', 'lib/embedding/retriever.js',
];
for (const file of requiredSource) check(`source ${file}`, exists(file));

for (const file of [
  'test/installer-profile.test.js', 'test/installer-rollback.test.js',
  'test/repair-summary-index-readonly.test.js', 'test/taxonomy-channel.test.js',
  'REPORTS/RC2_CHANGE_SUMMARY.md',
  'test/installer-yaml.test.js', 'test/installer-rollback-safety.test.js',
  'test/full-snapshot-sequence.test.js', 'REPORTS/RC3_CHANGE_SUMMARY.md',
]) check(`RC2/RC3 file ${file}`, exists(file));

const configureSource = exists('install/configure-profile.mjs') ? fs.readFileSync(path.join(root, 'install/configure-profile.mjs'), 'utf8') : '';
check('installer uses yaml parser', /from ['"]yaml['"]/.test(configureSource) && configureSource.includes('parseDocument'));

const indexSource = exists('lib/index.js') ? fs.readFileSync(path.join(root, 'lib/index.js'), 'utf8') : '';
check('state version reads package version', indexSource.includes('version: PACKAGE_VERSION,'));
const guardSource = exists('lib/channel-guard.js') ? fs.readFileSync(path.join(root, 'lib/channel-guard.js'), 'utf8') : '';
check('channel-free tools narrowed', guardSource.includes('CHANNEL_FREE_TOOLS = Object.freeze([])') && guardSource.includes('isChannelFreeToolCall'));
const repairScript = exists('scripts/repair-summary-index.mjs') ? fs.readFileSync(path.join(root, 'scripts/repair-summary-index.mjs'), 'utf8') : '';
check('repair-summary-index checks before init', repairScript.indexOf('if (!apply)') >= 0 && repairScript.indexOf('if (!apply)') < repairScript.indexOf('await store.init()'));

if (releaseMode) {
  for (const rel of ['node_modules', 'runtime', 'models/embedding', '.git', '.dsh']) {
    check(`release excludes ${rel}`, !exists(rel));
  }
  const allFiles = filesUnder('.');
  const huge = allFiles.filter((rel) => fs.statSync(path.join(root, rel)).size > 20 * 1024 * 1024);
  check('no file >20MB in release', huge.length === 0, huge.join(', '));
  const bad = allFiles.filter((rel) => /(^|\/)(node_modules|\.git|runtime|vectors)(\/|$)|\.(onnx|whl|tgz|zip)$/i.test(rel));
  check('no runtime/model/archive files in release', bad.length === 0, bad.join(', '));
}

if (exists('MANIFEST.json')) {
  const manifest = readJson('MANIFEST.json');
  check('manifest internal version', manifest.internalVersion === pkg.version);
  check('manifest feature count', Array.isArray(manifest.features) && manifest.features.length >= 20);
  check('manifest config key count', manifest.config?.keyCount === Object.keys(manifest.config?.defaults ?? {}).length);
  const missing = [];
  const mismatched = [];
  for (const [rel, meta] of Object.entries(manifest.fileHashes ?? {})) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) { missing.push(rel); continue; }
    const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (sha !== meta.sha256) mismatched.push(rel);
  }
  check('manifest file hashes resolve', missing.length === 0, missing.join(', '));
  check('manifest file hashes match', mismatched.length === 0, mismatched.join(', '));
  check('manifest excludes itself', !Object.prototype.hasOwnProperty.call(manifest.fileHashes ?? {}, 'MANIFEST.json'));
  if (exists('REPORTS/FILE_MANIFEST.sha256')) {
    const rows = fs.readFileSync(path.join(root, 'REPORTS/FILE_MANIFEST.sha256'), 'utf8').trim().split(/\r?\n/).filter(Boolean);
    let bad = 0;
    let hasManifest = false;
    for (const row of rows) {
      const m = /^([0-9a-f]{64})  (.+)$/.exec(row);
      if (!m) { bad += 1; continue; }
      if (m[2] === 'MANIFEST.json') hasManifest = true;
      const full = path.join(root, m[2]);
      if (!fs.existsSync(full)) { bad += 1; continue; }
      const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      if (sha !== m[1]) bad += 1;
    }
    check('file manifest covers MANIFEST.json', hasManifest);
    check('file manifest hashes match', bad === 0, String(bad));
  }
}

console.log(`package check: ${problems.length === 0 ? 'PASS' : 'FAIL'} — ${checks.length} checks, ${problems.length} problem(s)`);
for (const problem of problems) console.log(`- ${problem}`);
process.exit(problems.length === 0 ? 0 : 1);
