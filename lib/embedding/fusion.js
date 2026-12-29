/**
 * 关键词 × 向量 融合（第四组：最终混合算法）。
 *
 * 设计目标（对应 2B-1 结论）：
 * - 修掉"固定 0.5 加权导致正确条目排名下降"：按查询与候选的**字面强度动态给权**；
 * - 精确 ID/姓名/专有名词 → 关键词权重高；语义改写/零字面重合 → 向量权重高；
 * - 状态优先：当前事实默认压过 superseded/expired，历史意图下才反过来；
 * - 向量单独入选需要更高门槛（避免无关短句被硬塞进来）。
 */

export const FUSION_DEFAULTS = Object.freeze({
  mode: 'rrf',           // 'rrf'（最终）| 'dynamic'（加权）
  literalWeight: 0.65,   // mode=dynamic 时：有明确字面命中
  semanticWeight: 0.30,  // mode=dynamic 时：无字面/弱字面
  vectorOnlyMin: 0.62,   // 向量单独入选的门槛（校准自探针 max≈0.593）
  vectorOnlyFactor: 0.85,
  supersededFactor: 0.35,   // 当前状态提问下强烈压低过时事实（RRF 下需更狠）
  historicalBoost: 1.15,
  rrfK: 60,              // RRF 常数
  scale: 100,
});

const LITERAL_KINDS = ['关键词', '标签', '分类', '编号', 'ID'];

function hasLiteralMatch(candidate) {
  const matched = Array.isArray(candidate?.matched) ? candidate.matched : [];
  return matched.some((label) => LITERAL_KINDS.some((kind) => String(label).startsWith(kind)));
}

function statusFactor(status, historyIntent, options) {
  if (status === 'superseded' || status === 'expired') return historyIntent ? options.historicalBoost : options.supersededFactor;
  // 归档只是历史层，不是“已被替代”；非历史提问下保留温和权重，避免融合把精确归档命中挤出注入窗口。
  if (status === 'historical') return historyIntent ? options.historicalBoost : Math.max(Number(options.supersededFactor ?? 0.35), 0.75);
  return 1;
}

/**
 * @param {object} input
 * @param {Array} input.candidates 关键词候选（已过 minScore）
 * @param {Map<string,{sim:number,source:string}>} input.vectorHits
 * @param {(source:string,id:string)=>object|null} input.resolve 用真实语料构造候选
 * @param {boolean} input.historyIntent
 * @param {object} [input.options]
 */
export function fuseCandidates(input = {}) {
  const options = { ...FUSION_DEFAULTS, ...(input.options ?? {}) };
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const historyIntent = input.historyIntent === true;
  const vectorHits = input.vectorHits instanceof Map ? input.vectorHits : new Map();
  const maxKeyword = candidates.reduce((max, item) => Math.max(max, Number(item.score) || 0), 0) || 1;

  // 关键词通道排名（用于 RRF）
  const keywordRank = new Map();
  [...candidates]
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
    .forEach((item, index) => keywordRank.set(`${item.source}:${item.id}`, index + 1));
  // 向量通道排名（Map 插入顺序即相似度降序）
  const vectorRank = new Map();
  let vectorRankCursor = 1;
  for (const [key, hit] of vectorHits) {
    const sim = Math.max(0, Math.min(1, Number(hit?.sim) || 0));
    if (sim < 0.0001) continue;
    vectorRank.set(key, vectorRankCursor);
    vectorRankCursor += 1;
  }

  const fused = [];
  const seen = new Set();
  let keywordHit = 0;
  let vectorHit = 0;
  let bothHit = 0;

  const scoreOf = (source, id, keywordScore, sim, status, vectorOnly) => {
    const factor = statusFactor(status, historyIntent, options);
    if (options.mode === 'rrf') {
      const key = `${source}:${id}`;
      const kRank = keywordRank.get(key);
      const vRank = vectorRank.get(key);
      let rrf = 0;
      if (kRank) rrf += 1 / (options.rrfK + kRank);
      if (vRank) rrf += 1 / (options.rrfK + vRank);
      if (!vRank) rrf *= 0.9; // 只有关键词支持时略降，避免字面噪声压过语义正确项
      return Math.max(0.01, Number((options.scale * rrf * factor).toFixed(4)));
    }
    const literal = true; // 由调用方传入的 matched 决定（下面用 hasLiteralMatch 覆盖）
    const wK = literal ? options.literalWeight : options.semanticWeight;
    const wV = 1 - wK;
    const normK = keywordScore / maxKeyword;
    return Math.max(0.01, Number((options.scale * (wK * normK + wV * sim) * factor).toFixed(4)));
  };

  for (const candidate of candidates) {
    const key = `${candidate.source}:${candidate.id}`;
    const hit = vectorHits.get(key);
    const sim = hit ? Math.max(0, Math.min(1, Number(hit.sim) || 0)) : 0;
    keywordHit += 1;
    if (hit) bothHit += 1;
    let score;
    if (options.mode === 'rrf') {
      score = scoreOf(candidate.source, candidate.id, Number(candidate.score) || 0, sim, candidate.status, false);
    } else {
      const literal = hasLiteralMatch(candidate);
      const wK = literal ? options.literalWeight : options.semanticWeight;
      const wV = 1 - wK;
      const normK = (Number(candidate.score) || 0) / maxKeyword;
      score = Math.max(0.01, Number((options.scale * (wK * normK + wV * sim) * statusFactor(candidate.status, historyIntent, options)).toFixed(4)));
    }
    fused.push({
      ...candidate,
      score,
      keywordScore: Number(candidate.score) || 0,
      vectorScore: Number(sim.toFixed(4)),
      matched: hit ? [...(candidate.matched ?? []), '语义相关'] : candidate.matched,
    });
    seen.add(key);
  }

  // 向量单独入选（零字面重合但高可信）
  for (const [key, hit] of vectorHits) {
    const [source, id] = String(key).includes(':') ? String(key).split(/:(.+)/, 2).slice(0, 2) : ['active', key];
    const composite = `${source}:${id}`;
    if (seen.has(composite)) continue;
    const sim = Number(hit?.sim) || 0;
    if (sim < options.vectorOnlyMin) continue;
    const candidate = input.resolve?.(source, id) ?? null;
    if (!candidate) continue;
    vectorHit += 1;
    const score = options.mode === 'rrf'
      ? scoreOf(source, id, 0, sim, candidate.status, true)
      : Math.max(0.01, Number((options.scale * options.vectorOnlyFactor * sim * statusFactor(candidate.status, historyIntent, options)).toFixed(4)));
    fused.push({
      ...candidate,
      score,
      keywordScore: 0,
      vectorScore: Number(sim.toFixed(4)),
      matched: ['语义相关'],
      vectorOnly: true,
    });
    seen.add(composite);
  }

  fused.sort((a, b) => b.score - a.score);
  return {
    candidates: fused,
    stats: { keywordHit, vectorHit, bothHit, vectorOnly: vectorHit, mode: options.mode, maxKeyword },
  };
}
