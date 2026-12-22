// Googleカレンダーの「非公開URL（iCal形式）」から、指定日の予定を取り出す小さなパーサー
// 対応：終日・時刻つき・TZID・UTC、繰り返し（DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, UNTIL, COUNT, BYDAY, BYMONTHDAY）、
//       EXDATE、RECURRENCE-ID（個別に変更された回）、キャンセル済み

function unfold(text) {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}
function unescape(v) {
  return v.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();
}
function parseLine(line) {
  const i = line.indexOf(':');
  if (i < 0) return null;
  const left = line.slice(0, i), value = line.slice(i + 1);
  const [name, ...ps] = left.split(';');
  const params = {};
  for (const p of ps) { const [k, v] = p.split('='); params[k.toUpperCase()] = (v || '').replace(/"/g, ''); }
  return { name: name.toUpperCase(), params, value };
}

// あるタイムゾーンの壁時計時刻 → UTCミリ秒
function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = tzOffset(guess, tz);
  const t = guess - off;
  const off2 = tzOffset(t, tz);
  return off2 === off ? t : guess - off2;
}
function tzOffset(utcMs, tz) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(utcMs / 60000) * 60000;
  } catch { return 0; }
}
// UTCミリ秒 → あるタイムゾーンの {date:'YYYY-MM-DD', hm:'HH:MM'}
function utcToWall(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

// DTSTART などを、利用者のタイムゾーンでの {date, hm|null(終日)} に変換
function toWall(prop, userTz) {
  const v = prop.value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, , z] = m;
  if (h === undefined || prop.params.VALUE === 'DATE') return { date: `${y}-${mo}-${d}`, hm: null };
  let ms;
  if (z) ms = Date.UTC(+y, +mo - 1, +d, +h, +mi);
  else ms = zonedToUtc(+y, +mo, +d, +h, +mi, prop.params.TZID || userTz);
  return { ...utcToWall(ms, userTz), ms };
}

const dayNum = s => { const [y, m, d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 864e5); };
const fromDayNum = n => new Date(n * 864e5).toISOString().slice(0, 10);
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function parseRule(s) {
  const r = {};
  for (const kv of s.split(';')) { const [k, v] = kv.split('='); r[k.toUpperCase()] = v; }
  r.INTERVAL = Math.max(1, Number(r.INTERVAL) || 1);
  return r;
}
function ruleUntilDay(r, userTz) {
  if (!r.UNTIL) return Infinity;
  const w = toWall({ value: r.UNTIL, params: {} }, userTz);
  return w ? dayNum(w.date) : Infinity;
}
// 開始日 startDay の繰り返しが、日 day に当たるか（COUNT は別途）
function matchesRule(r, startDay, day) {
  if (day < startDay) return false;
  const s = new Date(startDay * 864e5), t = new Date(day * 864e5);
  const byday = r.BYDAY ? r.BYDAY.split(',') : null;
  switch (r.FREQ) {
    case 'DAILY':
      if (byday && !byday.some(b => b.slice(-2) === WD[t.getUTCDay()])) return false;
      return (day - startDay) % r.INTERVAL === 0;
    case 'WEEKLY': {
      const days = byday ? byday.map(b => b.slice(-2)) : [WD[s.getUTCDay()]];
      if (!days.includes(WD[t.getUTCDay()])) return false;
      const wk = n => Math.floor((n + (r.WKST === 'SU' ? 4 : 3)) / 7); // 1970-01-01は木曜。月曜始まり（WKST=SUなら日曜）
      return (wk(day) - wk(startDay)) % r.INTERVAL === 0;
    }
    case 'MONTHLY': {
      const months = (t.getUTCFullYear() - s.getUTCFullYear()) * 12 + t.getUTCMonth() - s.getUTCMonth();
      if (months % r.INTERVAL !== 0) return false;
      if (byday) return byday.some(b => nthWeekdayMatch(b, t));
      const md = r.BYMONTHDAY ? r.BYMONTHDAY.split(',').map(Number) : [s.getUTCDate()];
      const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
      return md.some(x => (x > 0 ? x : last + 1 + x) === t.getUTCDate());
    }
    case 'YEARLY': {
      if ((t.getUTCFullYear() - s.getUTCFullYear()) % r.INTERVAL !== 0) return false;
      const mon = r.BYMONTH ? r.BYMONTH.split(',').map(Number) : [s.getUTCMonth() + 1];
      if (!mon.includes(t.getUTCMonth() + 1)) return false;
      if (byday) return byday.some(b => nthWeekdayMatch(b, t));
      return t.getUTCDate() === s.getUTCDate();
    }
  }
  return false;
}
function nthWeekdayMatch(b, t) {
  const m = b.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
  if (!m || WD[t.getUTCDay()] !== m[2]) return false;
  if (!m[1]) return true;
  const n = Number(m[1]), d = t.getUTCDate();
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return n > 0 ? Math.ceil(d / 7) === n : Math.ceil((last - d + 1) / 7) === -n;
}
function occursOn(r, startDay, day, untilDay) {
  if (day > untilDay || !matchesRule(r, startDay, day)) return false;
  if (r.COUNT) {
    const count = Number(r.COUNT); let k = 0;
    for (let x = startDay; x <= day && x - startDay < 4000; x++) if (matchesRule(r, startDay, x)) { k++; if (k > count) return false; }
  }
  return true;
}

/** iCalテキストから、利用者のタイムゾーンで date（YYYY-MM-DD）の予定一覧を返す */
export function eventsOn(icsText, date, userTz = 'Asia/Tokyo') {
  const lines = unfold(icsText);
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = { exdates: [] }; continue; }
    if (line === 'END:VEVENT') { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const p = parseLine(line); if (!p) continue;
    if (p.name === 'SUMMARY') cur.summary = unescape(p.value);
    else if (p.name === 'DTSTART') cur.start = p;
    else if (p.name === 'DTEND') cur.end = p;
    else if (p.name === 'RRULE') cur.rrule = p.value;
    else if (p.name === 'EXDATE') for (const v of p.value.split(',')) cur.exdates.push({ value: v, params: p.params });
    else if (p.name === 'RECURRENCE-ID') cur.recurId = p;
    else if (p.name === 'UID') cur.uid = p.value;
    else if (p.name === 'STATUS') cur.status = p.value.toUpperCase();
  }
  const target = dayNum(date);
  const overridden = new Set(); // uid|date の個別変更・キャンセル
  for (const e of events) if (e.recurId) { const w = toWall(e.recurId, userTz); if (w) overridden.add(`${e.uid}|${w.date}`); }
  const out = [];
  for (const e of events) {
    if (!e.start || e.status === 'CANCELLED') continue;
    const s = toWall(e.start, userTz); if (!s) continue;
    const title = e.summary || '（予定）';
    if (e.rrule && !e.recurId) {
      if (overridden.has(`${e.uid}|${date}`)) continue;
      if (e.exdates.some(x => { const w = toWall(x, userTz); return w && w.date === date; })) continue;
      const r = parseRule(e.rrule);
      if (occursOn(r, dayNum(s.date), target, ruleUntilDay(r, userTz))) out.push({ hm: s.hm, title });
      continue;
    }
    if (s.hm === null) { // 終日（複数日にまたがる場合あり）
      const endDay = e.end ? dayNum(toWall(e.end, userTz).date) : dayNum(s.date) + 1;
      if (target >= dayNum(s.date) && target < Math.max(endDay, dayNum(s.date) + 1)) out.push({ hm: null, title });
    } else if (s.date === date) out.push({ hm: s.hm, title });
  }
  out.sort((a, b) => (a.hm === null ? -1 : b.hm === null ? 1 : a.hm.localeCompare(b.hm)));
  return out;
}

export function isCalendarUrl(u) {
  return typeof u === 'string' && u.length < 600 && /^https:\/\/calendar\.google\.com\/calendar\/ical\/[^\s]+\.ics$/.test(u);
}
export { fromDayNum };
