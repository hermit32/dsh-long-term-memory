/**
 * 2C-4 只读账号渠道调用器：只使用生产 DeepSeek 账号 grant（内存读取，不落盘、不修改凭据），
 * 请求固定走 deepseek-account 的 Messages 端点；不提供官方 API/第三方回退。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/** 从 DSH 安装目录或当前模块解析 js-yaml，不写死安装路径。 */
function loadYaml() {
  const candidates = [process.env.DSH_ROOT, process.env.DSH_INSTALL_DIR].filter(Boolean);
  for (const root of candidates) {
    try {
      const req = createRequire(path.join(root, 'package.json'));
      const mod = req('js-yaml');
      return mod.default ?? mod;
    } catch { /* try next */ }
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req('js-yaml');
    return mod.default ?? mod;
  } catch { /* fall through */ }
  throw new Error('未找到 js-yaml；请设置 DSH_ROOT 指向 DeepSeek Harness 安装目录');
}

let yamlCache = null;
function getYaml() {
  if (!yamlCache) yamlCache = loadYaml();
  return yamlCache;
}

export function defaultCredentialsFile() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, '.credentials.yaml');
}

export const ACCOUNT_BASE_URL = 'https://api.deepseek.com/anthropic';
export const ACCOUNT_MODEL = 'deepseek-flash';

export function readAccountToken(credentialsFile = defaultCredentialsFile()) {
  const doc = getYaml().load(fs.readFileSync(credentialsFile, 'utf8'));
  const record = doc?.records?.['deepseek-account-platform/default'];
  const token = record?.payload?.token;
  if (typeof token !== 'string' || !token.trim()) throw new Error('DeepSeek account token is not available');
  return token.trim();
}

function usageNumbers(usage) {
  return {
    inputTokens: Number(usage?.input_tokens ?? usage?.inputTokens ?? 0) || 0,
    outputTokens: Number(usage?.output_tokens ?? usage?.outputTokens ?? 0) || 0,
    cacheReadTokens: Number(usage?.cache_read_input_tokens ?? usage?.cacheReadTokens ?? 0) || 0,
    cacheCreationTokens: Number(usage?.cache_creation_input_tokens ?? usage?.cacheCreationTokens ?? 0) || 0,
  };
}

function addUsage(target, usage) {
  for (const [key, value] of Object.entries(usageNumbers(usage))) target[key] = (target[key] ?? 0) + value;
}

function parseSse(text) {
  const events = [];
  let data = '';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    if (rawLine.startsWith('data:')) data += `${rawLine.slice(5).trim()}\n`;
    else if (rawLine.trim() === '' && data) {
      try { events.push(JSON.parse(data.trim())); } catch { /* ignore keepalive */ }
      data = '';
    }
  }
  if (data.trim()) { try { events.push(JSON.parse(data.trim())); } catch { /* ignore */ } }
  return events;
}

function extractJsonResponse(json) {
  const text = (Array.isArray(json?.content) ? json.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('');
  return { text, usage: usageNumbers(json?.usage ?? {}) };
}

export function createAccountLlm(options = {}) {
  const baseURL = String(options.baseURL ?? ACCOUNT_BASE_URL).replace(/\/+$/, '');
  const model = String(options.model ?? ACCOUNT_MODEL);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const credentialsFile = options.credentialsFile ?? defaultCredentialsFile();
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
  return {
    provider: 'deepseek-account',
    model,
    async call({ system = '', prompt = '', maxTokens = 4000, effort = 'off', temperature } = {}) {
      const token = readAccountToken(credentialsFile);
      const body = {
        model,
        stream: true,
        messages: [{ role: 'user', content: String(prompt ?? '') }],
        max_tokens: Math.max(256, Number(maxTokens) || 4000),
        thinking: { type: effort === 'off' ? 'disabled' : 'enabled' },
        ...(effort === 'off' ? {} : { output_config: { effort } }),
        ...(system ? { system: String(system) } : {}),
        ...(temperature === undefined ? {} : { temperature }),
      };
      let response;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(options.timeoutMs ?? 300000)));
      timer.unref?.();
      try {
        response = await fetchImpl(`${baseURL}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': 'text/event-stream',
            'anthropic-version': '2023-06-01',
            'x-dsh-auth-token': token,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        const wrapped = new Error(`account transport error: ${String(error?.message ?? error)}`);
        wrapped.retryable = true;
        throw wrapped;
      }
      const contentType = String(response.headers?.get?.('content-type') ?? '');
      if (!response.ok) {
        let detail = '';
        try { detail = (await response.text()).slice(0, 300); } catch { /* ignore */ }
        const err = new Error(`account HTTP ${response.status}: ${detail.replace(/x-dsh-auth-token[^,}]*/gi, 'x-dsh-auth-token: [redacted]')}`);
        err.status = response.status;
        err.retryable = response.status === 429 || response.status >= 500;
        if (response.status === 401 || response.status === 403) err.authError = true;
        throw err;
      }
      if (contentType.includes('application/json')) {
        const json = await response.json();
        const parsed = extractJsonResponse(json);
        if (!parsed.text) throw new Error('account returned empty text');
        return { ...parsed, model, effort };
      }
      const sseText = await response.text();
      const events = parseSse(sseText);
      let text = '';
      const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
      let finish = '';
      for (const event of events) {
        if (event.type === 'message_start') addUsage(usage, event.message?.usage);
        if (event.type === 'message_delta') { addUsage(usage, event.usage); finish = String(event.delta?.stop_reason ?? finish); }
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += String(event.delta.text ?? '');
        if (event.type === 'error') {
          const err = new Error(`account stream error: ${String(event.error?.message ?? event.message ?? 'unknown')}`);
          err.retryable = /overload|rate|timeout|temporar/i.test(err.message);
          throw err;
        }
      }
      if (!text.trim()) throw new Error(`account returned empty text (finish=${finish || 'unknown'})`);
      return { text, usage, model, effort, finish };
    },
  };
}

/** 读取账号模型目录中的上下文窗口；失败时返回 null，调用方使用保守默认值。 */
export async function fetchAccountModelInfo(options = {}) {
  const base = new URL(String(options.baseURL ?? ACCOUNT_BASE_URL).replace(/\/+$/, ''));
  const url = `${base.origin}/models`;
  const token = readAccountToken(options.credentialsFile ?? defaultCredentialsFile());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'x-dsh-auth-token': token, 'accept': 'application/json' },
    });
    if (!response.ok) return null;
    const json = await response.json();
    const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const row = rows.find((item) => String(item?.id ?? item?.model ?? item?.name ?? '') === String(options.model ?? ACCOUNT_MODEL));
    return row ?? null;
  } catch {
    return null;
  }
}
