#!/usr/bin/env node
/**
 * 公开发布包隐私扫描。
 * 只使用通用模式（非特定私人的词表）；定向检查在隔离实验室单独完成。
 *
 * 用法: node tests/privacy-scan.mjs [root] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv.find((arg, i) => i > 1 && !arg.startsWith('--')) ?? '.');
const jsonMode = process.argv.includes('--json');
const SKIP_DIRS = new Set(['node_modules', '.git', 'runtime', 'models', '.cache', '.downloads']);
const SKIP_FILES = new Set(['privacy-scan.mjs']);
const PLACEHOLDER_USERS = new Set(['example', 'tester', 'user', 'demo', 'public', '[用户]']);
const findings = [];

const patterns = [
  { id: 'windows-user-path', re: /\b[A-Za-z]:\\Users\\([^\\\s"'`]+)/gi, check: (m) => !PLACEHOLDER_USERS.has(m[1].toLowerCase()) },
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+\/-]{24,}={0,2}/g },
  { id: 'sk-token', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g, check: (m) => !/^\d+$/.test(m[0].slice(3)) && !/(example|fake|test|xxxx)/i.test(m[0]) },
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { id: 'dsh-auth-token-value', re: /x-dsh-auth-token["']?\s*[:=]\s*["'][A-Za-z0-9._~+\/-]{16,}["']/gi },
  { id: 'credential-assignment', re: /(?:api[_-]?key|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*["'][^"']{8,}["']/gi },
];
const forbiddenPathPatterns = [
  /(^|\/)(\.git|node_modules)(\/|$)/i,
  /(^|\/)(runtime|vectors)(\/|$)/i,
  /(^|\/)models\/embedding(\/|$)/i,
  /(^|\/)(corrupt|dream)(\/|$)/i,
  /(^|\/)(deploy-backups|backups?)(\/|$)/i,
  /(^|\/)[^/]+\.(onnx|whl|tgz|zip)$/i,
  /(^|\/)(raw_memories|memory_summary|floating_core|memoir)\.md$/i,
  /(^|\/)(state|usage|curator|dreaming|deepmem|runtime)\.json$/i,
  /(^|\/)(tombstones|revisions|journal|usage|core_history|retrieval_log|llm_calls|assisted_log|memoir_changes)\.jsonl$/i,
];
// 虚构演示数据是唯一允许的“记忆库”目录。
function underAllowedExample(rel) {
  return rel.replace(/\\/g, '/').startsWith('examples/demo-memory/');
}
function add(file, line, id, excerpt) {
  findings.push({ file, line, id, excerpt: String(excerpt).replace(/\s+/g, ' ').slice(0, 120) });
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SKIP_FILES.has(entry.name)) continue;
    const relNoRoot = `/${rel}`;
    if (!underAllowedExample(rel)) {
      for (const pattern of forbiddenPathPatterns) {
        if (pattern.test(relNoRoot)) {
          add(rel, 0, 'forbidden-file', rel);
          break;
        }
      }
    }
    if (/\.(png|jpe?g|webp|gif|ico|pdf|zip|gz|onnx|whl|dll|exe)$/i.test(entry.name)) continue;
    let text;
    try {
      const stat = fs.statSync(full);
      if (stat.size > 8 * 1024 * 1024) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const pattern of patterns) {
        pattern.re.lastIndex = 0;
        let match;
        while ((match = pattern.re.exec(lines[i])) !== null) {
          if (pattern.check && !pattern.check(match)) continue;
          add(rel, i + 1, pattern.id, lines[i]);
        }
      }
    }
  }
}
walk(root);

const result = { ok: findings.length === 0, root, findings, scannedAt: new Date().toISOString() };
if (jsonMode) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`privacy scan: ${result.ok ? 'PASS' : 'FAIL'} — ${findings.length} finding(s) in ${root}`);
  for (const item of findings.slice(0, 100)) console.log(`- ${item.file}:${item.line} [${item.id}] ${item.excerpt}`);
  if (findings.length > 100) console.log(`... ${findings.length - 100} more`);
}
process.exit(result.ok ? 0 : 1);
