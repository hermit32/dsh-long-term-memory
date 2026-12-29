#!/usr/bin/env node
/**
 * 校验本地 embedding 运行环境：启动 stdio worker，依次执行 health / info / embed / shutdown。
 * 不联网、不写模型目录、不输出输入正文。
 *
 * 用法：
 *   node install/verify-embedding.mjs --python <python.exe> --worker <embed_worker.py> --model-dir <dir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? '') : fallback;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const python = arg('python', path.join(process.env.DSH_MEMORY_ROOT ?? path.resolve(here, '..'), 'runtime', 'embedding', 'python', 'python.exe'));
const worker = arg('worker', path.join(process.env.DSH_MEMORY_ROOT ?? path.resolve(here, '..'), 'runtime', 'embedding', 'worker', 'embed_worker.py'));
const modelDir = arg('model-dir', path.join(process.env.DSH_MEMORY_ROOT ?? path.resolve(here, '..'), 'models', 'embedding', 'bge-m3-onnx-int8'));
const timeoutMs = Math.max(5000, Number(arg('timeout-ms', 120000)));

for (const [label, file] of [['python', python], ['worker', worker], ['model', path.join(modelDir, 'model_int8.onnx')], ['tokenizer', path.join(modelDir, 'tokenizer.json')]]) {
  if (!fs.existsSync(file)) {
    console.error(`embedding verify failed: ${label} missing: ${file}`);
    process.exit(2);
  }
}

const child = spawn(python, [worker], {
  env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', FEIYU_EMBED_MODEL_DIR: modelDir, FEIYU_EMBED_THREADS: '4' },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});
let stderr = '';
let stdoutBuffer = '';
const pending = new Map();
let nextId = 1;
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });

function request(op, payload = {}, timeout = timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${op}`));
    }, timeout);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer, op });
    child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
  });
}

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  stdoutBuffer += chunk;
  let index = stdoutBuffer.indexOf('\n');
  while (index >= 0) {
    const line = stdoutBuffer.slice(0, index).trim();
    stdoutBuffer = stdoutBuffer.slice(index + 1);
    if (line) {
      try {
        const message = JSON.parse(line);
        const item = pending.get(message.id);
        if (item) {
          clearTimeout(item.timer);
          pending.delete(message.id);
          if (message.ok) item.resolve(message.result ?? {});
          else item.reject(new Error(`${item.op}: ${message.error?.code ?? 'error'}: ${message.error?.message ?? 'unknown'}`));
        }
      } catch {
        // Ignore malformed lines; the request timeout reports the failure.
      }
    }
    index = stdoutBuffer.indexOf('\n');
  }
});

child.on('error', (error) => {
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(error);
  }
});

try {
  const health = await request('health', {}, Math.max(timeoutMs, 180000));
  const info = await request('info');
  const embed = await request('embed', { texts: ['阿澈喜欢在雨天整理读书笔记。'] });
  const vector = embed?.vectors?.[0];
  const norm = Array.isArray(vector) ? Math.hypot(...vector) : 0;
  const result = {
    ok: health.ready === true && info.dim === 1024 && embed.dim === 1024 && embed.n === 1 && Math.abs(norm - 1) < 1e-4,
    health,
    info,
    embed: { dim: embed.dim, n: embed.n, tokens: embed.tokens, elapsed_ms: embed.elapsed_ms, norm: Number(norm.toFixed(6)) },
    stderr: stderr.slice(-1000),
  };
  if (!result.ok) {
    console.error(JSON.stringify(result, null, 2));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error), stderr: stderr.slice(-1000) }, null, 2));
  process.exitCode = 1;
} finally {
  try { await request('shutdown', {}, 5000); } catch { /* best effort */ }
  try { child.stdin.end(); } catch { /* best effort */ }
  setTimeout(() => { try { child.kill(); } catch { /* best effort */ } process.exit(process.exitCode ?? 0); }, 300).unref?.();
}
