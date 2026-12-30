/** 只读日记。原始条目始终是唯一数据源，不生成额外的记忆或向量。 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UNDATED = 'undated';

function validDay(day) {
  if (!DAY.test(day)) return false;
  const millis = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === day;
}

/** 与 MemoirStore._stamp 同为 UTC+8。对缺少时间的记录不补造时分。 */
function momentOf(value) {
  const raw = String(value ?? '').trim();
  const unknown = { day: UNDATED, clock: '', sort: '' };
  // 只采纳一个完整的显式日期。月日、相对时间、范围和多日期均保留原文。
  const full = /^(\d{4})(?:年(\d{1,2})月(\d{1,2})日?|([./-])(\d{1,2})\4(\d{1,2}))(.*)$/u.exec(raw);
  if (!full) return unknown;
  const day = [full[1], (full[2] ?? full[5]).padStart(2, '0'), (full[3] ?? full[6]).padStart(2, '0')].join('-');
  if (!validDay(day)) return unknown;
  let tail = full[7];
  const dateOnly = { day, clock: '', sort: day + 'T' };
  if (!tail) return dateOnly;
  // 星期、节日、上下午等不会改变明确的日期。只保留已知的文字标注。
  const caption = /^(?:[，,\s·、]*[（(]?(?:星期[一二三四五六日天]|周[一二三四五六日天]|清晨|凌晨|早上|上午|中午|下午|傍晚|晚上|晚间|夜间|深夜|平安夜|圣诞节|元旦|除夕|春节|中秋节|国庆节)[）)]?)+$/u;
  if (caption.test(tail)) return dateOnly;
  // 只剥离白名单标注，范围、第二个日期和未知说明均不会被悄悄截掉。
  const prefix = /^([^0-9]+?)(?=\d{1,2}:)/u.exec(tail)?.[1]?.trimEnd();
  let period = '';
  if (prefix && caption.test(prefix)) {
    const periods = prefix.match(/清晨|凌晨|早上|上午|中午|下午|傍晚|晚上|晚间|夜间|深夜/gu) ?? [];
    if (periods.length > 1) return unknown;
    period = periods[0] ?? '';
    tail = tail.slice(prefix.length).trimStart();
  } else {
    if (!/^[Tt\s]/.test(tail) && !full[2]) return unknown;
    tail = tail.replace(/^[Tt]|^\s+/, '');
  }
  const time = /^([01]?\d|2[0-3]):([0-5]\d)(:[0-5]\d(?:\.\d+)?)?(Z|[+-](?:0\d|1[0-3]):?[0-5]\d|[+-]14:?00)?(.*)$/i.exec(tail);
  if (!time || (time[5] && !caption.test(time[5]))) return unknown;
  // 带中文时段的 08:30-10:30 更像范围，不按负时区换算。
  if (period && time[4]?.startsWith('-')) return unknown;
  let hour = Number(time[1]);
  // 兼容“下午 3:30”和“下午 15:30”。时段矛盾或难辨时只保留日期。
  if (/^(下午|傍晚|晚上|晚间|夜间|深夜)$/.test(period)) {
    if (hour === 0 || hour === 12) return dateOnly;
    if (hour < 12) hour += 12;
    if (period === '下午' && hour > 18) return dateOnly;
    if (period !== '下午' && hour < 16) return dateOnly;
  } else if (period === '中午') {
    if (hour === 1 || hour === 2) hour += 12;
    if (hour < 11 || hour > 14) return dateOnly;
  } else if (period && hour >= 12) {
    return dateOnly;
  }
  const iso = day + 'T' + String(hour).padStart(2, '0') + ':' + time[2] + (time[3] || ':00') + (time[4] || '+08:00');
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return unknown;
  const local = new Date(timestamp + 8 * 3600000).toISOString();
  return { day: local.slice(0, 10), clock: local.slice(11, 16), sort: local };
}

function compareRows(a, b) {
  if (a.sort === b.sort) return a.entry.id.localeCompare(b.entry.id);
  return a.sort < b.sort ? -1 : 1;
}

/** 供 Deep 的最近 N 条窗口使用。无明确日期者仅补足剩余位置，不冒充最近事件。 */
export function chronologically(entries) {
  return entries.map(entry => ({ entry, sort: momentOf(entry.at).sort }))
    .sort(compareRows).map(row => row.entry);
}

export function readDiary(entries, options = {}) {
  const requested = String(options.date ?? '');
  if (requested && requested !== UNDATED && !validDay(requested)) throw new TypeError('请选择有效日期 YYYY-MM-DD');
  const keyword = String(options.query ?? '').trim().toLowerCase();
  if (keyword.length > 120) throw new TypeError('搜索词过长');
  const byDay = new Map();
  for (const entry of entries) {
    if (entry.status === 'archived' && options.includeArchived !== true) continue;
    const { title, background, course, followup, quote } = entry;
    if (keyword && ![entry.at, title, background, course, followup, quote].some(v => String(v ?? '').toLowerCase().includes(keyword))) continue;
    const moment = momentOf(entry.at);
    if (!byDay.has(moment.day)) byDay.set(moment.day, []);
    byDay.get(moment.day).push({ ...moment, entry });
  }
  const keys = [...byDay.keys()].sort();
  const date = requested || keys.filter(day => day !== UNDATED).at(-1) || keys[0] || '';
  const rows = byDay.get(date) ?? [];
  // 阅读时先列有具体时刻的片段，其余在同一天的末尾展示。
  rows.sort((a, b) => Number(!a.clock) - Number(!b.clock) || compareRows(a, b));

  // 只折叠相同时间、正文和状态完全一致的片段，保留来源。不同经历不强行合并。
  const moments = new Map();
  const related = new Set();
  for (const { entry, clock } of rows) {
    const { id, title, at, background, course, quote, followup, status } = entry;
    const key = JSON.stringify([at, title, background, course, quote, followup, status]);
    if (!moments.has(key)) {
      moments.set(key, { title, clock, at, background, course, quote, followup, archived: status === 'archived', ids: [] });
    }
    moments.get(key).ids.push(id);
    for (const ref of entry.related ?? []) related.add(ref);
  }
  const days = keys.map(day => ({ date: day, count: byDay.get(day).length }));
  const linked = keys.filter(day => day !== date && byDay.get(day).some(({ entry }) =>
    entry.related?.some(ref => related.has(ref))));
  return { date, days, moments: [...moments.values()], linked };
}
