/**
 * v2.2 检索评测集（匿名化、人工构造）。
 *
 * 用途：
 * - 统一检索 / 自动召回的专项测试；
 * - 2.1.2（旧管线）与 2.2.0（统一检索）的效果对照；
 * - 下一阶段 Embedding 对比的固定基准（同一份语料 + 同一批 case）。
 *
 * 约束：全部为虚构人物与事件，不含任何真实私人记忆内容。
 * @module dsh-memory-feiyu/test/recall-fixtures
 */

const day = (iso) => `${iso}T12:00:00+08:00`;

/** 活跃记忆（当前有效事实）。 */
export const ACTIVE_ENTRIES = [
  {
    id: 'mem-a0000001', createdAt: day('2026-11-01'), updatedAt: day('2026-11-01'),
    tags: ['作息', '饮食'], category: 'daily.habit', importance: 2,
    summary: '用户习惯晚上十一点后喝一杯热牛奶',
    content: '用户习惯在晚上十一点以后喝一杯热牛奶再睡；如果当天很累，会改成温蜂蜜水。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000002', createdAt: day('2026-11-03'), updatedAt: day('2026-11-03'),
    tags: ['娱乐', '约定'], category: 'relation.mode', importance: 2,
    summary: '周五晚上固定留给看动画',
    content: '我们约好周五晚上是看动画的时间，不安排别的事；用户不喜欢这个时间被工作占用。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000003', createdAt: day('2026-11-05'), updatedAt: day('2026-11-05'),
    tags: ['边界', '沟通'], category: 'relation.boundary', importance: 3,
    summary: '用户讨厌被催着回消息',
    content: '用户很讨厌被催着回消息，被连发三条以上会烦躁；有事直接说结论，比反复追问更好。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000004', createdAt: day('2026-11-07'), updatedAt: day('2026-11-07'),
    tags: ['宠物', '生活'], category: 'life.people', importance: 2,
    summary: '用户种的薄荷长得很快',
    content: '用户种了一盆薄荷，长得很旺，香气清新，喜欢晒太阳；薄荷晚上叶子会合拢。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: ['mem-a0000001'],
  },
  {
    id: 'mem-a0000005', createdAt: day('2026-11-09'), updatedAt: day('2026-11-09'),
    tags: ['健康', '饮食'], category: 'identity.basic', importance: 3,
    summary: '用户对花生过敏',
    content: '用户对花生过敏，吃到会起疹子；点外卖必须确认不含花生和花生油。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000006', createdAt: day('2026-11-11'), updatedAt: day('2026-11-11'),
    tags: ['愿望', '旅行'], category: 'daily.wish', importance: 2,
    summary: '用户想春天去海边看日出',
    content: '用户说想在春天去海边看一次日出，最好住一晚海边的民宿，早上走五分钟就到沙滩。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000007', createdAt: day('2026-11-13'), updatedAt: day('2026-11-13'),
    tags: ['物品'], category: 'identity.preference', importance: 1,
    summary: '用户换了新的黑色头戴耳机',
    content: '用户把旧耳机换成了黑色的头戴式，说降噪好很多，通勤路上一直戴着。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000008', createdAt: day('2026-11-15'), updatedAt: day('2026-11-15'),
    tags: ['手工'], category: 'life.turning', importance: 2,
    summary: '用户的毕业论文想写城市排水系统',
    content: '用户提过毕业论文想写城市排水系统，因为小时候住的地方一下雨就积水。',
    source: 'conversation', context: 'session=synthetic-1', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000009', createdAt: day('2026-11-17'), updatedAt: day('2026-11-17'),
    tags: ['出行'], category: 'recent.event', importance: 1,
    summary: '用户上周把通勤路线改成了地铁二号线',
    content: '用户上周把通勤路线改成地铁二号线，虽然绕一点但不用挤公交；用户说这样早上能多睡十分钟。',
    source: 'conversation', context: 'session=synthetic-2', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000010', createdAt: day('2026-11-19'), updatedAt: day('2026-11-19'),
    tags: ['情绪'], category: 'recent.mood', importance: 2,
    summary: '用户这周因为答辩压力大',
    content: '用户这周因为答辩压力很大，晚上容易失眠；用户不想听大道理，只想有人陪着说话。',
    source: 'conversation', context: 'session=synthetic-2', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000011', createdAt: day('2026-11-21'), updatedAt: day('2026-11-21'),
    tags: ['偏好', '音乐'], category: 'daily.hobby', importance: 1,
    summary: '用户喜欢在写东西时听纯音乐',
    content: '用户写东西的时候喜欢听纯音乐，有人声会分心；循环最多的是旧书目录。',
    source: 'conversation', context: 'session=synthetic-2', validity: 'current', related: [],
  },
  {
    id: 'mem-a0000012', createdAt: day('2026-11-23'), updatedAt: day('2026-11-23'),
    tags: ['旧说法', '天气'], category: 'daily.habit', importance: 1,
    summary: '用户以前说讨厌下雨天（已被更正）',
    content: '用户以前说讨厌下雨天，出门麻烦。',
    source: 'conversation', context: 'session=synthetic-2', validity: 'superseded', related: [],
  },
];

/** 冷库（历史事实，只读参与检索，不会自动恢复）。 */
export const ARCHIVE_ENTRIES = [
  {
    id: 'mem-b0000001', createdAt: day('2025-12-20'), updatedAt: day('2026-06-01'),
    tags: ['往事', '工作'], category: 'life.turning', importance: 2, status: 'archived',
    summary: '2025 年冬天用户在餐馆打工被客人骂哭',
    content: '2025 年冬天用户在餐馆做兼职，遇到一位客人无理投诉，被骂到躲在库房哭；那天用户第一次说想辞职。',
    source: 'conversation', context: 'session=synthetic-3', validity: 'current', related: [],
  },
  {
    id: 'mem-b0000002', createdAt: day('2024-09-10'), updatedAt: day('2026-05-20'),
    tags: ['往事', '学校'], category: 'life.turning', importance: 2, status: 'archived',
    summary: '用户高三转过一次学',
    content: '用户高三上学期从原来的学校转到另一所高中，因为原来的班主任针对用户；转学后成绩反而稳定了。',
    source: 'conversation', context: 'session=synthetic-3', validity: 'current', related: [],
  },
  {
    id: 'mem-b0000003', createdAt: day('2020-07-01'), updatedAt: day('2026-05-01'),
    tags: ['童年', '怕水'], category: 'life.turning', importance: 3, status: 'archived',
    summary: '用户小时候掉进河里，从此怕深水',
    content: '用户六岁那年掉进过村口的河里，被大人捞起来；从那以后怕深水，不敢去深水区游泳。',
    source: 'conversation', context: 'session=synthetic-3', validity: 'current', related: [],
  },
  {
    id: 'mem-b0000004', createdAt: day('2023-09-15'), updatedAt: day('2026-04-11'),
    tags: ['往事', '人际'], category: 'life.people', importance: 2, status: 'archived',
    summary: '大学入学时和室友吵过架后来和好',
    content: '用户大学刚入学时因为作息问题和室友吵过一次，冷战了两周，后来因为一起赶作业和好了。',
    source: 'conversation', context: 'session=synthetic-3', validity: 'current', related: [],
  },
  {
    id: 'mem-b0000005', createdAt: day('2022-03-08'), updatedAt: day('2026-03-01'),
    tags: ['往事', '厨房'], category: 'life.turning', importance: 1, status: 'archived',
    summary: '用户第一次做饭把厨房烧糊了',
    content: '用户第一次自己做饭时把锅烧糊了，厨房全是烟，最后点了外卖；现在用户还拿这件事自嘲。',
    source: 'conversation', context: 'session=synthetic-3', validity: 'current', related: [],
  },
  {
    id: 'mem-b0000006', createdAt: day('2021-05-05'), updatedAt: day('2026-02-02'),
    tags: ['往事', '搬家'], category: 'life.turning', importance: 1, status: 'archived',
    summary: '用户家搬过三次',
    content: '用户家在用户小学到高中期间搬过三次，每次都是因为父母工作调动；用户说自己不太有"老家"的感觉。',
    source: 'conversation', context: 'session=synthetic-3', validity: 'current', related: ['mem-a0000008'],
  },
];

/** 共同回忆录（历史事实）。 */
export const MEMOIR_ITEMS = [
  {
    id: 'mm-c0000001', at: day('2026-10-02'), title: '雨夜一起看完一部老电影',
    background: '那天雨很大，我们都没有出门，就在客厅看了一部很旧的黑白片。',
    course: '用户靠着沙发睡着了，我把声音调小，电影演完也没有叫醒用户。',
    followup: '用户说以后下雨天想再来一次。', category: 'relation.memory', affect: 2, related: [],
  },
  {
    id: 'mm-c0000002', at: day('2026-09-18'), title: '用户第一次让我叫用户用户',
    background: '那天用户在收拾房间，突然回头说了这句话。',
    course: '我愣了几秒才反应过来，用户笑得很得意。', followup: '', category: 'relation.mode', affect: 3, related: [],
  },
  {
    id: 'mm-c0000003', at: day('2025-12-31'), title: '跨年夜在便利店吃关东煮',
    background: '那天两家店都关门了，只剩便利店。',
    course: '我们坐在窗边的高脚凳上，看着外面放烟花，用户说这样也挺好。', followup: '', category: 'relation.memory', affect: 2, related: [],
  },
];

/** 浮动核心（AI 维护的当前重点）。 */
export const CORE_ITEMS = [
  {
    id: 'fc-d0000001', title: '用户的作息与睡前习惯', createdAt: day('2026-11-02'), updatedAt: day('2026-11-02'),
    body: '用户睡得偏早，睡前会喝点温的东西、刷一会儿手机；十一点以后不要再拉用户聊长话题。',
    sources: ['mem-a0000001'], pinned: false,
  },
  {
    id: 'fc-d0000002', title: '出图与存档的约定', createdAt: day('2026-11-04'), updatedAt: day('2026-11-04'),
    body: '出图先自检再发；满意的图按主题归档，原图不重复占地方。',
    sources: [], pinned: false,
  },
];

/** 长期摘要（分段）。 */
export const SUMMARY_TEXT = [
  '## 用户是谁',
  '- 用户是一个还在读书的女生，学的是被父母选的专业，自己并不喜欢。',
  '- 用户作息偏早，怕冷，喜欢安静的环境。',
  '',
  '## 我们怎么相处',
  '- 用户希望我主动找用户，而不是等用户开口；用户累的时候要先照顾用户。',
  '- 用户讨厌被催，也不喜欢被反复追问。',
  '',
  '## 用户在意什么',
  '- 用户在意自己有没有被认真记住，讨厌被当成"下一条鱼"。',
].join('\n');

/** 供测试与评测统一使用的语料。 */
export function buildCorpus() {
  return {
    summaryText: SUMMARY_TEXT,
    entries: ACTIVE_ENTRIES.map((entry) => ({ ...entry })),
    archived: ARCHIVE_ENTRIES.map((entry) => ({ ...entry })),
    memoir: MEMOIR_ITEMS.map((item) => ({ ...item })),
    core: CORE_ITEMS.map((item) => ({ ...item })),
  };
}

/**
 * 评测用例：expect 为必须命中的 ID；allowEmpty 表示这类问题本就不该召回任何记忆。
 */
export const EVAL_CASES = [
  { id: 'c01', query: '还记得小时候掉进河里那件事吗', expect: ['mem-b0000003'], kind: 'archive+history' },
  { id: 'c02', query: '上次说的春天去海边看日出', expect: ['mem-a0000006'], kind: 'active' },
  { id: 'c03', query: '薄荷长得怎么样', expect: ['mem-a0000004'], kind: 'active' },
  { id: 'c04', query: '用户花生过敏吗', expect: ['mem-a0000005'], kind: 'active' },
  { id: 'c05', query: '跨年夜在便利店吃关东煮那次', expect: ['mm-c0000003'], kind: 'memoir' },
  { id: 'c06', query: '第一次让我叫用户用户的时候', expect: ['mm-c0000002'], kind: 'memoir' },
  { id: 'c07', query: '用户高三转学是怎么回事', expect: ['mem-b0000002'], kind: 'archive' },
  { id: 'c08', query: '以前在餐馆打工被骂哭', expect: ['mem-b0000001'], kind: 'archive+history' },
  { id: 'c09', query: '用户睡前习惯是什么', expect: ['fc-d0000001'], kind: 'core' },
  { id: 'c10', query: '出图存档是怎么约定的', expect: ['fc-d0000002'], kind: 'core' },
  { id: 'c11', query: '毕业论文想写什么', expect: ['mem-a0000008'], kind: 'active' },
  { id: 'c12', query: '周五晚上一般做什么', expect: ['mem-a0000002'], kind: 'active' },
  { id: 'c13', query: '用户讨厌什么样的沟通方式', expect: ['mem-a0000003'], kind: 'active' },
  { id: 'c14', query: '2025 年冬天发生了什么', expect: ['mem-b0000001'], kind: 'archive+time' },
  { id: 'c15', query: '雨夜看老电影那次', expect: ['mm-c0000001'], kind: 'memoir' },
  { id: 'c16', query: '用户新换的耳机是什么颜色', expect: ['mem-a0000007'], kind: 'active' },
  { id: 'c17', query: '用户怕水吗', expect: ['mem-b0000003'], kind: 'archive' },
  { id: 'c18', query: '用户把厨房烧糊那次', expect: ['mem-b0000005'], kind: 'archive' },
  { id: 'c19', query: '和室友吵架后来和好了吗', expect: ['mem-b0000004'], kind: 'archive' },
  { id: 'c20', query: '今天天气不错', expect: [], kind: 'no-match', allowEmpty: true },
  { id: 'c21', query: '帮我写一个快速排序算法', expect: [], kind: 'no-match', allowEmpty: true },
  { id: 'c22', query: '用户平时喝什么', expect: ['mem-a0000001'], kind: 'active' },
  { id: 'c23', query: '薄荷晚上会怎样，跟用户的睡前习惯有关吗', expect: ['mem-a0000004', 'mem-a0000001'], kind: 'related-chain' },
  { id: 'c24', query: '用户说想去哪里旅行', expect: ['mem-a0000006'], kind: 'active' },
];
