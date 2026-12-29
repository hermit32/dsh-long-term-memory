/**
 * 长期记忆的六大分类体系（v2.1）。
 *
 * 纯函数模块：不做 IO，也不依赖 DSH 运行时。
 * 分类 ID 形如 `identity.basic`，父级为 `identity`。
 * - 允许一段对话产生多条不同分类的记忆；
 * - 分类不强制填满，未知/无法判断时返回空字符串，由调用方决定是否使用 `history.event` 兜底；
 * - 读旧数据时没有分类字段的条目返回空字符串，不会被强行归类。
 * @module dsh-memory-feiyu/taxonomy
 */

/** 一级分类与二级分类定义。keywords 只用于本地推断，不限制模型选择。 */
export const TAXONOMY = Object.freeze([
  {
    id: 'identity',
    label: '核心人格与身份',
    description: '用户是谁：基本信息、性格价值观、稳定的个人偏好',
    children: [
      {
        id: 'identity.basic',
        label: '用户基本信息',
        description: '称呼、年龄/年级、专业、生活环境、家庭成员等客观身份信息',
        keywords: ['我是', '我叫', '名字', '称呼', '岁', '年级', '专业', '学校', '大学', '宿舍', '家里', '父母', '生日', '住在', '工作', '实习'],
      },
      {
        id: 'identity.values',
        label: '性格与价值观',
        description: '性格倾向、在意的东西、判断标准、原则与底线',
        keywords: ['性格', '其实我', '我觉得', '价值观', '原则', '底线', '讨厌被', '受不了', '在意', '重视', '看不上', '宁愿', '不想成为'],
      },
      {
        id: 'identity.preference',
        label: '个人偏好',
        description: '稳定的喜好与厌恶：口味、风格、审美、音乐、题材偏好',
        keywords: ['喜欢', '不喜欢', '讨厌', '偏好', '口味', '风格', '审美', '听着', '爱吃', '爱看', '最烦', '受不了'],
      },
    ],
  },
  {
    id: 'relation',
    label: '情感与关系',
    description: '用户和我的关系：情感需求、相处方式、共同回忆、称呼玩笑、边界',
    children: [
      {
        id: 'relation.need',
        label: '情感需求',
        description: '用户希望被怎样对待、需要什么样的陪伴与回应',
        keywords: ['陪我', '陪我聊', '抱抱', '安慰', '别走', '想被', '需要你', '想你了', '孤独', '难过的时候', '撒娇', '哄我'],
      },
      {
        id: 'relation.mode',
        label: '相处方式',
        description: '双方形成的互动习惯、沟通节奏、协作方式',
        keywords: ['以后我们', '我们说好', '一起', '约定', '照旧', '老规矩', '先问我', '先问', '先被问', '擅自', '不要擅自', '别自作主张', '直接说', '跟我讲'],
      },
      {
        id: 'relation.memory',
        label: '共同回忆',
        description: '双方共同经历过的、有纪念意义的时刻（详细叙事放共同回忆录）',
        keywords: ['还记得', '那天', '第一次', '一起做', '我们做过', '当时你', '曾经', '去年', '那次'],
      },
      {
        id: 'relation.nickname',
        label: '特殊称呼与玩笑',
        description: '只属于双方的称呼、梗、玩笑与内部语言',
        keywords: ['叫你', '喊你', '外号', '梗', '开玩笑', '小满', '阿澈', '自称', '口头禅'],
      },
      {
        id: 'relation.boundary',
        label: '情感边界',
        description: '不能碰的话题、不能做的行为、需要提前确认的尺度',
        keywords: ['不要', '不许', '禁止', '别碰', '不能问', '别提', '边界', '不能画', '不许说', '再这样', '越界'],
      },
    ],
  },
  {
    id: 'life',
    label: '人生经历',
    description: '成长轨迹：成长经历、重要人物、人生转折、个人成长',
    children: [
      {
        id: 'life.growth',
        label: '成长经历',
        description: '从小到大影响用户的经历、家庭与教育背景',
        keywords: ['小时候', '以前', '高中', '初中', '家里', '父母', '搬家', '转学', '长大', '童年'],
      },
      {
        id: 'life.people',
        label: '重要人物',
        description: '对用户重要的人：家人、朋友、老师、同学及其关系',
        keywords: ['朋友', '室友', '同学', '老师', '导师', '我妈', '我爸', '爷爷', '奶奶', '姐姐', '哥哥', '弟弟', '妹妹'],
      },
      {
        id: 'life.turning',
        label: '人生转折',
        description: '改变方向的决定与事件：专业选择、考试、迁移、重大变故',
        keywords: ['决定', '转专业', '保研', '考研', '挂科', '补考', '重修补', '搬去', '退学', '换了', '志愿', '录取'],
      },
      {
        id: 'life.growthpoint',
        label: '个人成长',
        description: '用户自己意识到的变化、领悟与进步',
        keywords: ['学会了', '想通了', '不再', '现在能', '成长', '变了', '明白', '放下', '开始习惯'],
      },
    ],
  },
  {
    id: 'daily',
    label: '日常生活',
    description: '日常层：生活习惯、兴趣爱好、生活趣事、愿望与期待',
    children: [
      {
        id: 'daily.habit',
        label: '生活习惯',
        description: '作息、饮食、通勤、学习与作息规律等日常习惯',
        keywords: ['每天', '习惯', '早上', '晚上', '熬夜', '起床', '吃饭', '午睡', '作息', '通勤', '自习'],
      },
      {
        id: 'daily.hobby',
        label: '兴趣爱好',
        description: '会主动投入时间的事：游戏、音乐、画画、番剧、追更等',
        keywords: ['玩', '游戏', '听歌', '画画', '看番', '追番', '小说', '漫画', '手办', '乐器', '运动', '摄影'],
      },
      {
        id: 'daily.fun',
        label: '生活趣事',
        description: '轻松好笑的小事、日常片段与可爱细节',
        keywords: ['哈哈', '笑死', '好笑', '有趣', '可爱', '糗', '尴尬', '翻车', '意外'],
      },
      {
        id: 'daily.wish',
        label: '愿望与期待',
        description: '想做的事、想去的地方、期待的未来',
        keywords: ['想去', '想要', '希望', '以后想', '计划去', '期待', '梦想', '攒钱', '等毕业'],
      },
    ],
  },
  {
    id: 'recent',
    label: '近期状态',
    description: '有时效的状态：当前情绪、最近发生的事、未解决的烦恼、值得关心的事',
    children: [
      {
        id: 'recent.mood',
        label: '当前情绪',
        description: '此刻或最近几天的情绪状态（有时效，不要固化成性格）',
        keywords: ['今天心情', '有点累', '烦', '焦虑', '压力', '开心', '难受', 'emo', '睡不着', '崩了', '低落'],
      },
      {
        id: 'recent.event',
        label: '最近发生的事情',
        description: '近期事件：课程、考试、实验、出行、项目节点',
        keywords: ['今天', '昨天', '这周', '刚才', '明天', '考试', '实验课', '上课', '开会', '截止', '交了', '做完'],
      },
      {
        id: 'recent.worry',
        label: '尚未解决的烦恼',
        description: '还没解决、仍在影响用户的问题',
        keywords: ['还没', '没解决', '卡住', '不知道怎么办', '担心', '怕', '拖', '来不及', '纠结'],
      },
      {
        id: 'recent.care',
        label: '值得后续关心的事情',
        description: '之后值得回头问一句的事情与承诺',
        keywords: ['记得问我', '之后告诉', '回头', '下次', '到时候', '等结果', '复查', '面试', '体检'],
      },
    ],
  },
  {
    id: 'history',
    label: '历史档案',
    description: '档案层：原始对话、情景事件、历史变化',
    children: [
      {
        id: 'history.raw',
        label: '原始对话',
        description: '值得保留原话的对话片段（原话引用）',
        keywords: ['原话', '聊天记录', '对话', '当时说', '原句'],
      },
      {
        id: 'history.event',
        label: '情景事件',
        description: '完整情景事件：时间、背景、经过、后续',
        keywords: ['事件', '情景', '经过', '后来', '结果', '当天'],
      },
      {
        id: 'history.change',
        label: '历史变化',
        description: '某条记忆后来被修正、替代或失效的记录',
        keywords: ['改为', '更正', '其实不是', '后来才知道', '推翻', '纠正', '之前记错'],
      },
    ],
  },
]);

/** 二级分类扁平表。 */
export const TAXONOMY_NODES = Object.freeze(TAXONOMY.flatMap((top) => top.children.map((child) => ({
  id: child.id,
  label: child.label,
  description: child.description,
  keywords: child.keywords ?? [],
  parentId: top.id,
  parentLabel: top.label,
}))));

const NODE_BY_ID = new Map(TAXONOMY_NODES.map((node) => [node.id, node]));
const TOP_BY_ID = new Map(TAXONOMY.map((top) => [top.id, top]));

/** 近期状态类记忆的默认可信有效期（小时）：情绪/状态不应永久固化。 */
export const TRANSIENT_CATEGORIES = Object.freeze(['recent.mood', 'recent.event', 'recent.worry', 'recent.care']);
export const DEFAULT_TRANSIENT_TTL_HOURS = 720;

const SEPARATORS = /[\/\\>·|→]+/u;

/**
 * 规范化分类路径。
 * 接受 `identity.basic`、`核心人格与身份/用户基本信息`、`用户基本信息`、
 * `核心人格与身份`（退化为该一级分类下第一个子类）等写法。
 * @param {string} input
 * @returns {string} 合法分类 ID，无法识别时返回空字符串
 */
export function normalizeCategory(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  if (NODE_BY_ID.has(raw)) return raw;
  if (TOP_BY_ID.has(raw)) return TOP_BY_ID.get(raw).children[0].id;
  const topByLabel = TAXONOMY.find((node) => node.label === raw);
  if (topByLabel) return topByLabel.children[0].id;
  const parts = raw.split(SEPARATORS).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const top = TAXONOMY.find((node) => node.label === parts[0] || node.id === parts[0]);
    if (top) {
      const child = top.children.find((node) => node.label === parts[1] || node.id === parts[1]);
      if (child) return child.id;
    }
  }
  const byLabel = TAXONOMY_NODES.find((node) => node.label === raw);
  if (byLabel) return byLabel.id;
  return '';
}

/** 分类是否合法（必须是二级分类）。 */
export function isValidCategory(id) {
  return NODE_BY_ID.has(String(id ?? '').trim());
}

/** 取分类的中文两级路径，例如「核心人格与身份 / 用户基本信息」。 */
export function categoryPath(id) {
  const node = NODE_BY_ID.get(String(id ?? '').trim());
  return node ? `${node.parentLabel} / ${node.label}` : '';
}

/** 取一级分类 ID。 */
export function topCategoryId(id) {
  const node = NODE_BY_ID.get(String(id ?? '').trim());
  return node?.parentId ?? '';
}

/** 是否是近期状态类（有时效）的分类。 */
export function isTransientCategory(id) {
  return TRANSIENT_CATEGORIES.includes(String(id ?? '').trim());
}

const TYPE_HINTS = Object.freeze({
  profile: 'identity.basic',
  identity: 'identity.basic',
  personality: 'identity.values',
  preference: 'identity.preference',
  need: 'relation.need',
  relationship: 'relation.mode',
  memory: 'relation.memory',
  joke: 'relation.nickname',
  boundary: 'relation.boundary',
  growth: 'life.growth',
  people: 'life.people',
  turning: 'life.turning',
  growthpoint: 'life.growthpoint',
  habit: 'daily.habit',
  hobby: 'daily.hobby',
  fun: 'daily.fun',
  wish: 'daily.wish',
  mood: 'recent.mood',
  event: 'recent.event',
  worry: 'recent.worry',
  care: 'recent.care',
  important_event: 'history.event',
  decision: 'life.turning',
  goal: 'daily.wish',
  project: 'recent.event',
});

function countMatches(text, keywords) {
  let hits = 0;
  const matched = [];
  for (const keyword of keywords) {
    if (!keyword) continue;
    // 否定语境不算正向命中：例如「不喜欢」不应同时计入「喜欢」。
    let counted = false;
    let from = 0;
    while (from <= text.length - keyword.length) {
      const at = text.indexOf(keyword, from);
      if (at === -1) break;
      const before = at > 0 ? text[at - 1] : '';
      // 「要不要」里的「不要」不是否定；「不喜欢」里的「喜欢」不是正向偏好。
      const negated = (/[不没别未]/.test(before) && !/^[不没别未]/.test(keyword))
        || (/^不/.test(keyword) && /[要]/.test(before));
      if (!negated) { counted = true; break; }
      from = at + keyword.length;
    }
    if (counted) {
      hits += 1;
      matched.push(keyword);
    }
  }
  return { hits, matched };
}

/**
 * 按正文与标签推断分类。
 * 明确事实来自文本命中；无法判断时返回空 id（不强行归类）。
 * @param {{text?:string, tags?:string|string[], memoryType?:string}} input
 * @returns {{id:string, confidence:number, basis:string[]}}
 */
export function classifyText(input = {}) {
  const text = String(input.text ?? '');
  const tags = Array.isArray(input.tags) ? input.tags : String(input.tags ?? '').split(/[,，]/).filter(Boolean);
  const type = String(input.memoryType ?? '').trim().toLowerCase();
  const hint = TYPE_HINTS[type];
  if (hint && NODE_BY_ID.has(hint)) {
    return { id: hint, confidence: 0.8, basis: [`memoryType=${type}`] };
  }
  const haystack = `${text}\n${tags.join(' ')}`;
  if (!haystack.trim()) return { id: '', confidence: 0, basis: [] };

  const scored = TAXONOMY_NODES.map((node) => {
    const { hits, matched } = countMatches(haystack, node.keywords);
    return { node, hits, matched };
  }).filter((item) => item.hits > 0)
    .sort((a, b) => b.hits - a.hits || (a.node.id < b.node.id ? -1 : 1));
  if (scored.length === 0) return { id: '', confidence: 0, basis: [] };
  const best = scored[0];
  // 命中强度归一：1 个关键词 = 0.45，2 个 = 0.6，3 个以上封顶 0.75。
  const confidence = Math.min(0.75, 0.3 + best.hits * 0.15);
  return { id: best.node.id, confidence: Number(confidence.toFixed(2)), basis: best.matched.slice(0, 4) };
}

/** 渲染分类树文本，供提示词与设置页使用。 */
export function renderTaxonomyTree() {
  const lines = [];
  for (const top of TAXONOMY) {
    lines.push(`${top.label}（${top.id}）`);
    for (const child of top.children) {
      lines.push(`  - ${child.label}（${child.id}）：${child.description}`);
    }
  }
  return lines.join('\n');
}

/** 供模型提示使用的紧凑清单（一级 + 二级 ID 与标签）。 */
export function taxonomyChoices() {
  return TAXONOMY_NODES.map((node) => `${node.id}（${node.parentLabel} / ${node.label}）`).join('\n');
}

/** 分类覆盖统计：哪些分类已经有多少条记忆。 */
export function coverageOf(entries) {
  const counts = {};
  for (const node of TAXONOMY_NODES) counts[node.id] = 0;
  for (const entry of entries ?? []) {
    const id = normalizeCategory(entry?.category);
    if (id && Object.prototype.hasOwnProperty.call(counts, id)) counts[id] += 1;
  }
  const missing = TAXONOMY_NODES.filter((node) => counts[node.id] === 0).map((node) => node.id);
  return { counts, missing };
}
