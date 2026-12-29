/**
 * 记忆渠道守卫（v2.2.1）。
 *
 * 目标：把「谁能碰用户的私人记忆」收敛成一套统一判定，后台模型与主聊天两条路径共用。
 *
 * 两类通道：
 * 1) 后台记忆模型通道（Curator / Dreaming / 深度提取 / 深度整合 / 补偿 / 未来语义筛选）
 *    - 只允许白名单供应商（默认 deepseek-account）；
 *    - 未配置时使用安全默认值 deepseek-account/deepseek-flash；
 *    - 配置不完整、渠道非法、模型非法、推理强度不被适配器支持 → 一律安全暂停，绝不回退 DSH 默认或其它云端供应商。
 * 2) 主聊天通道（初始快照 / 增量同步 / 压缩后重注入 / 自动召回 / 记忆工具 / 冷库 / 回忆录）
 *    - 必须依据**当前实际请求的模型选择**（agent/pre-step 的 modelSelection 或 agent.modelSelection()），
 *      不依据记忆配置，也不依据模型名字猜测；
 *    - 渠道无法确认时按"未授权"处理（fail-closed）。
 *
 * 纯函数 + 极少量只读探测，不读写记忆数据，不调用模型。
 * @module dsh-memory-feiyu/channel-guard
 */

/** 允许处理私人记忆的供应商白名单（唯一来源；后续新增任务必须走这里）。 */
export const MEMORY_PROVIDER_ALLOWLIST = Object.freeze(['deepseek-account']);

/** 白名单渠道下允许使用的模型（DeepSeek 官方目录）。 */
// v2.3.0：后台记忆模型严格限定 Flash（不含 deepseek-v4-pro），主聊天仍只校验供应商。
export const MEMORY_MODEL_ALLOWLIST = Object.freeze(['deepseek-flash']);

/** 未配置时使用的安全默认值。 */
export const SAFE_MEMORY_ROUTE = Object.freeze({
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  reasoningEffort: 'low',
  source: 'safe-default',
});

/**
 * 2C-3：辅助检索专用白名单。
 * 只增加 DeepSeek 官方 API 渠道；正式 Curator/Dreaming/深度记忆仍走上面的账号渠道白名单。
 * 不包含 qwe、pojia 或任何其他第三方供应商。
 */
export const ASSISTED_PROVIDER_ALLOWLIST = Object.freeze(['deepseek-account', 'deepseek-official']);

export const SAFE_ASSISTED_ROUTE = Object.freeze({
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  reasoningEffort: 'off',
  source: 'assisted-safe-default',
});

/**
 * 2C-3：解析辅助检索路由。失败时返回 blocked，调用方只能本地回退，绝不切到其他供应商。
 * @param {{assistedProvider?:string, assistedModel?:string, assistedReasoningEffort?:string}} config
 */
export function resolveAssistedMemoryRoute(config = {}) {
  const providerRaw = String(config.assistedProvider ?? '').trim().toLowerCase();
  const modelRaw = String(config.assistedModel ?? '').trim().toLowerCase();
  const effortRaw = String(config.assistedReasoningEffort ?? '').trim().toLowerCase();
  if (!providerRaw && !modelRaw) {
    return {
      ok: true,
      route: { ...SAFE_ASSISTED_ROUTE, ...(effortRaw ? { reasoningEffort: effortRaw } : {}) },
      source: SAFE_ASSISTED_ROUTE.source,
      reason: '',
      detail: '',
    };
  }
  if (providerRaw && !isAllowedProvider(providerRaw, ASSISTED_PROVIDER_ALLOWLIST)) {
    return {
      ok: false,
      route: null,
      source: 'blocked',
      reason: 'assisted-provider-not-allowed',
      detail: `辅助检索渠道不在白名单内：${providerRaw}`,
    };
  }
  if (!providerRaw || !modelRaw) {
    return {
      ok: false,
      route: null,
      source: 'blocked',
      reason: 'assisted-incomplete-config',
      detail: '辅助检索渠道配置不完整（provider/model 必须同时给出）',
    };
  }
  const model = normalizeProvider(modelRaw);
  if (!MEMORY_MODEL_ALLOWLIST.map(normalizeProvider).includes(model)) {
    return {
      ok: false,
      route: null,
      source: 'blocked',
      reason: 'assisted-model-not-allowed',
      detail: `辅助检索模型不在允许列表内：${modelRaw}`,
    };
  }
  if (effortRaw && !DEEPSEEK_EFFORTS.includes(effortRaw)) {
    return {
      ok: false,
      route: null,
      source: 'blocked',
      reason: 'assisted-reasoning-effort-not-supported',
      detail: `辅助检索推理强度不被 DeepSeek 适配器支持：${effortRaw}`,
    };
  }
  return {
    ok: true,
    route: {
      provider: providerRaw,
      model,
      reasoningEffort: effortRaw || SAFE_ASSISTED_ROUTE.reasoningEffort,
      source: 'assisted-config-allowed',
    },
    source: 'assisted-config-allowed',
    reason: '',
    detail: '',
  };
}

/** DeepSeek 适配器实际支持的推理强度（它没有 medium）。 */
export const DEEPSEEK_EFFORTS = Object.freeze(['off', 'low', 'high', 'max']);

/** 插件自己注入的消息来源（含召回/快照/渠道提示），切换渠道时必须能识别并剥离。 */
export const PRIVATE_MESSAGE_KINDS = Object.freeze(['feiyu-memory', 'feiyu-memory-recall']);

/** 可能返回私人正文的工具前缀。 */
export const PRIVATE_TOOL_PREFIX = 'memory_';

/** 整个工具都不依赖聊天渠道的白名单；当前没有无条件免渠道工具。 */
export const CHANNEL_FREE_TOOLS = Object.freeze([]);

/** 只有 memory_taxonomy 的纯静态 tree 操作不需要渠道授权；coverage/assign/classify 仍走普通记忆门禁。 */
export function isChannelFreeToolCall(toolName, args = {}) {
  if (toolName === 'memory_taxonomy') return String(args?.action ?? 'tree').trim().toLowerCase() === 'tree';
  return CHANNEL_FREE_TOOLS.includes(toolName);
}

export const CHANNEL_NOTICE = '（记忆系统：当前会话使用的模型没有访问私人记忆的授权，本轮已暂停记忆读写与检索。）';
export const CHANNEL_BLOCK_NOTICE = '记忆系统已阻止本次请求：本会话历史中含有私人记忆内容（或无法确认），而当前模型渠道未获授权。请切回 DeepSeek 账号渠道，或新建一个不含私人历史的新会话继续。';

/** 供应商 id 规范化（大小写/空白不影响判定）。 */
export function normalizeProvider(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** 是否在白名单内。 */
export function isAllowedProvider(value, allowlist = MEMORY_PROVIDER_ALLOWLIST) {
  const provider = normalizeProvider(value);
  if (!provider) return false;
  return allowlist.map(normalizeProvider).includes(provider);
}

const REASON_TEXT = Object.freeze({
  'incomplete-config': '记忆模型渠道配置不完整（provider/model 必须同时给出）',
  'provider-not-allowed': '记忆模型渠道不在白名单内',
  'model-not-allowed': '记忆模型不在允许列表内',
  'reasoning-effort-not-supported': '推理强度不被 DeepSeek 适配器支持',
});

/**
 * 解析后台记忆模型路由。
 *
 * 与 2.2.0 的区别：**不再回退 DSH 全局默认模型**。未配置 = 安全默认值；配置异常 = 安全暂停。
 * @param {{memoryModelProvider?:string, memoryModel?:string, memoryReasoningEffort?:string}} config
 * @returns {{ok:boolean, route:object|null, source:string, reason:string, detail:string}}
 */
export function resolveMemoryRoute(config = {}) {
  const providerRaw = String(config.memoryModelProvider ?? '').trim();
  const modelRaw = String(config.memoryModel ?? '').trim();
  const effortRaw = String(config.memoryReasoningEffort ?? '').trim().toLowerCase();

  if (!providerRaw && !modelRaw) {
    return {
      ok: true,
      route: { ...SAFE_MEMORY_ROUTE, ...(effortRaw ? { reasoningEffort: effortRaw } : {}) },
      source: SAFE_MEMORY_ROUTE.source,
      reason: '',
      detail: '',
    };
  }
  // 先判渠道，再判完整性：非法渠道要报"渠道非法"，而不是"配置不全"。
  if (providerRaw && !isAllowedProvider(providerRaw)) {
    return {
      ok: false,
      route: null,
      source: 'blocked',
      reason: 'provider-not-allowed',
      detail: `${REASON_TEXT['provider-not-allowed']}：${providerRaw}`,
    };
  }
  if (!providerRaw || !modelRaw) {
    return { ok: false, route: null, source: 'blocked', reason: 'incomplete-config', detail: REASON_TEXT['incomplete-config'] };
  }
  const model = normalizeProvider(modelRaw);
  if (!MEMORY_MODEL_ALLOWLIST.map(normalizeProvider).includes(model)) {
    return {
      ok: false,
      route: null,
      source: 'blocked',
      reason: 'model-not-allowed',
      detail: `${REASON_TEXT['model-not-allowed']}：${modelRaw}`,
    };
  }
  if (effortRaw && !DEEPSEEK_EFFORTS.includes(effortRaw)) {
    return {
      ok: false,
      route: null,
      source: 'blocked',
      reason: 'reasoning-effort-not-supported',
      detail: `${REASON_TEXT['reasoning-effort-not-supported']}：${effortRaw}`,
    };
  }
  return {
    ok: true,
    route: {
      provider: MEMORY_PROVIDER_ALLOWLIST[0],
      model,
      reasoningEffort: effortRaw || SAFE_MEMORY_ROUTE.reasoningEffort,
      source: 'config-allowed',
    },
    source: 'config-allowed',
    reason: '',
    detail: '',
  };
}

/** 从模型选择对象里取渠道（不猜名字，只读结构）。 */
export function selectionChannel(selection) {
  const provider = String(selection?.provider ?? '').trim();
  const model = String(selection?.model ?? '').trim();
  return { provider, model, present: Boolean(provider && model) };
}

/**
 * 主聊天渠道判定：当前请求会不会把内容发给白名单供应商。
 * @param {object|null|undefined} selection agent/pre-step 的 modelSelection，或 agent.modelSelection() 的组合结果
 * @returns {{allowed:boolean, verified:boolean, provider:string, model:string, reason:string}}
 */
export function chatVerdict(selection) {
  const channel = selectionChannel(selection);
  if (!channel.present) {
    // 无法确认渠道：按未授权处理（fail-closed）。
    return { allowed: false, verified: false, provider: channel.provider, model: channel.model, reason: 'channel-unknown' };
  }
  if (isAllowedProvider(channel.provider)) {
    return { allowed: true, verified: true, provider: channel.provider, model: channel.model, reason: 'ok' };
  }
  return { allowed: false, verified: true, provider: channel.provider, model: channel.model, reason: 'provider-not-allowed' };
}

/**
 * 取"下一次请求"会用的模型选择：pending 优先（用户刚切换），否则 lastUsed，再退回 options。
 * @param {object} agent
 */
export function agentNextSelection(agent) {
  try {
    const state = typeof agent?.modelSelection === 'function' ? agent.modelSelection() : null;
    if (state?.pending?.provider) return state.pending;
    if (state?.lastUsed?.provider) return state.lastUsed;
  } catch {
    // 读不到就继续尝试下面的接口。
  }
  try {
    const current = agent?.model?.current?.();
    if (current?.provider) return current;
  } catch {
    // 忽略。
  }
  return null;
}

/** 取"刚刚这次请求"用的模型选择（工具输出要随下一次请求发送，因此仍需用 agentNextSelection 判定）。 */
export function agentLastSelection(agent) {
  try {
    const state = typeof agent?.modelSelection === 'function' ? agent.modelSelection() : null;
    if (state?.lastUsed?.provider) return state.lastUsed;
    if (state?.pending?.provider) return state.pending;
  } catch {
    // 忽略。
  }
  return null;
}

/** 判断一条会话事件是否包含私人记忆（快照/召回/记忆工具调用或结果）。 */
export function isPrivateEvent(event) {
  const data = event?.data ?? {};
  const kind = String(data?.source?.kind ?? data?.message?.source?.kind ?? '');
  // 渠道提示本身不含私人内容，不能算"历史里有私人记忆"。
  if (kind === 'feiyu-channel-notice') return false;
  if (kind && (PRIVATE_MESSAGE_KINDS.includes(kind) || kind.startsWith('feiyu-'))) return true;
  const tool = String(data?.name ?? data?.tool ?? data?.toolName ?? '');
  if (tool.startsWith(PRIVATE_TOOL_PREFIX)) return true;
  return false;
}

/**
 * 会话历史里是否已经存在私人记忆。
 * @param {Array} events 已取到的事件数组
 * @returns {'present'|'absent'} 仅在"事件数组有效"时给出结论；无法判定请用 privateHistoryState()
 */
export function historyHasPrivateContext(events) {
  for (const event of events ?? []) {
    if (isPrivateEvent(event)) return true;
  }
  return false;
}

/** 历史判定的三态。 */
export const HISTORY_STATE = Object.freeze({ PRESENT: 'present', ABSENT: 'absent', UNKNOWN: 'unknown' });

/**
 * v2.2.2：三态历史判定（fail-closed）。
 *
 * - `present`：确认历史里有私人记忆；
 * - `absent` ：确认没有（事件数组有效且扫描完成）；
 * - `unknown`：读不到 / 结构异常 / 被截断无法确认 —— 一律按"有私人记忆"对待。
 *
 * @param {object} agent
 * @returns {{state:'present'|'absent'|'unknown', reason:string, events:number, privateEvents:number, signature:string}}
 */
export function privateHistoryState(agent) {
  let events;
  try {
    events = agent?.session?.snapshotEvents?.();
  } catch (error) {
    return { state: 'unknown', reason: `events-throw:${String(error?.message ?? error).slice(0, 60)}`, events: 0, privateEvents: 0, signature: 'throw' };
  }
  if (!Array.isArray(events)) {
    return { state: 'unknown', reason: 'events-not-array', events: 0, privateEvents: 0, signature: 'not-array' };
  }
  let privateEvents = 0;
  let lastSeq = 0;
  let lastTime = 0;
  for (const event of events) {
    if (isPrivateEvent(event)) privateEvents += 1;
    const seq = Number(event?.seq ?? 0);
    if (Number.isFinite(seq) && seq > lastSeq) lastSeq = seq;
    const time = Number(event?.time ?? 0);
    if (Number.isFinite(time) && time > lastTime) lastTime = time;
  }
  // 缓存签名必须包含"内容可能变化"的维度：事件数、最大 seq、最大时间，避免"数量相同但内容已变"的误判。
  const signature = `${events.length}:${lastSeq}:${lastTime}:${privateEvents}`;
  return {
    state: privateEvents > 0 ? 'present' : 'absent',
    reason: privateEvents > 0 ? 'history-contains-private' : 'history-clean',
    events: events.length,
    privateEvents,
    signature,
  };
}

/** 渠道状态的一句话描述（供诊断/状态接口）。 */
export function describeVerdict(verdict) {
  if (!verdict) return 'unknown';
  if (verdict.allowed) return `${verdict.provider}/${verdict.model} 已授权`;
  const text = verdict.verified ? `渠道 ${verdict.provider}/${verdict.model} 未授权` : '渠道无法确认';
  return `${text}（${verdict.reason}）`;
}
