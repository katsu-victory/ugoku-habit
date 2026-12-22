// うごく習慣ラボ：通知サーバー（Cloudflare Worker）
// - 静的ファイル（public/）の配信
// - /api/* : 通知の購読・スケジュール更新・実施済みの連絡
// - 毎分の Cron で、各ユーザーの現地時刻に合わせて Web Push を送信
// 保存するのは「通知先・時刻設定・きっかけの文言・最後に実施した日付」と、希望者のみ「Googleカレンダーの非公開URL」。
// 運動や体調の記録は受け取らない。カレンダーの中身は保存せず、通知を作るときに読むだけ。
import { sendPush, generateVapidKeys } from './webpush.js';
import { eventsOn, isCalendarUrl } from './ical.js';

// 初回アクセス時にテーブルと通知用の鍵を自動で用意する（手作業のセットアップ不要）
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, tz TEXT NOT NULL DEFAULT 'Asia/Tokyo', days TEXT NOT NULL DEFAULT '[]', cue_time TEXT NOT NULL DEFAULT '', nudge_time TEXT NOT NULL DEFAULT '', review INTEGER NOT NULL DEFAULT 1, anchor TEXT NOT NULL DEFAULT '', behavior TEXT NOT NULL DEFAULT '', minutes INTEGER NOT NULL DEFAULT 0, mini TEXT NOT NULL DEFAULT '', last_done TEXT NOT NULL DEFAULT '', last_rest TEXT NOT NULL DEFAULT '', sent TEXT NOT NULL DEFAULT '{}', updated INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
];
let ready = null;
async function setup(env) {
  if (!ready) ready = (async () => {
    await env.DB.batch(SCHEMA.map(q => env.DB.prepare(q)));
    for (const col of [`cal_url TEXT NOT NULL DEFAULT ''`, `agenda_am TEXT NOT NULL DEFAULT ''`, `agenda_pm TEXT NOT NULL DEFAULT ''`, `ex TEXT NOT NULL DEFAULT '[]'`]) {
      try { await env.DB.prepare(`ALTER TABLE subs ADD COLUMN ${col}`).run(); } catch { /* 追加済み */ }
    }
    let row = await env.DB.prepare(`SELECT v FROM meta WHERE k='vapid'`).first();
    if (!row) {
      const k = await generateVapidKeys();
      await env.DB.prepare(`INSERT OR IGNORE INTO meta (k,v) VALUES ('vapid',?1)`).bind(JSON.stringify(k)).run();
      row = await env.DB.prepare(`SELECT v FROM meta WHERE k='vapid'`).first();
    }
    return JSON.parse(row.v);
  })().catch(e => { ready = null; throw e; });
  return ready;
}

// GitHub Pages など別サイトに置いたアプリからも使えるように CORS を許可
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
});
// 運動タブのリンク（通知から直接開く）。URLはサーバー側で固定し、任意のURLは受け付けない
export const EX_LINKS = {
  hiit: { url: 'https://katsu-victory.github.io/hiit-liff/', title: '⏱ インターバルタイマーの時間です', body: 'タップするとすぐ始められます' },
  squat: { url: 'https://ahanailab.github.io/Exgame12/', title: '🦵 スクワットマスターの時間です', body: 'タップするとすぐ始められます' },
};
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const clip = (s, n) => String(s ?? '').slice(0, n);

function cleanSchedule(s = {}) {
  const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number).filter(d => d >= 0 && d <= 6))] : [];
  return {
    tz: typeof s.tz === 'string' && s.tz.length < 64 ? s.tz : 'Asia/Tokyo',
    days: JSON.stringify(days),
    cue_time: s.cue && HHMM.test(s.cueTime || '') ? s.cueTime : '',
    nudge_time: s.nudge && HHMM.test(s.nudgeTime || '') ? s.nudgeTime : '',
    review: s.review ? 1 : 0,
    anchor: clip(s.anchor, 60), behavior: clip(s.behavior, 40), minutes: Math.max(0, Math.min(300, Number(s.minutes) || 0)), mini: clip(s.mini, 60),
    last_done: /^\d{4}-\d\d-\d\d$/.test(s.lastDone || '') ? s.lastDone : '',
    last_rest: /^\d{4}-\d\d-\d\d$/.test(s.lastRest || '') ? s.lastRest : '',
    cal_url: isCalendarUrl(s.calUrl) ? s.calUrl : '',
    agenda_am: HHMM.test(s.agendaAm || '') ? s.agendaAm : '',
    agenda_pm: HHMM.test(s.agendaPm || '') ? s.agendaPm : '',
    ex: JSON.stringify((Array.isArray(s.ex) ? s.ex : []).filter(x => x && EX_LINKS[x.id] && HHMM.test(x.time || '')).map(x => ({ id: x.id, time: x.time })).slice(0, 4)),
  };
}
function validSub(sub) {
  return sub && typeof sub.endpoint === 'string' && sub.endpoint.startsWith('https://') && sub.endpoint.length < 1024
    && sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string';
}

async function handleApi(req, env, url) {
  const path = url.pathname;
  const keys = await setup(env);
  if (path === '/api/vapid' && req.method === 'GET') return json({ publicKey: keys.publicKey });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }

  if (path === '/api/subscribe') {
    if (!validSub(body.subscription)) return json({ error: 'bad subscription' }, 400);
    const s = cleanSchedule(body.schedule);
    const sub = body.subscription;
    await env.DB.prepare(`INSERT INTO subs (endpoint,p256dh,auth,tz,days,cue_time,nudge_time,review,anchor,behavior,minutes,mini,last_done,last_rest,sent,updated,cal_url,agenda_am,agenda_pm,ex)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,'{}',?15,?16,?17,?18,?19)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh=?2,auth=?3,tz=?4,days=?5,cue_time=?6,nudge_time=?7,review=?8,anchor=?9,behavior=?10,minutes=?11,mini=?12,last_done=?13,last_rest=?14,updated=?15,cal_url=?16,agenda_am=?17,agenda_pm=?18,ex=?19`)
      .bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, s.tz, s.days, s.cue_time, s.nudge_time, s.review, s.anchor, s.behavior, s.minutes, s.mini, s.last_done, s.last_rest, Date.now(), s.cal_url, s.agenda_am, s.agenda_pm, s.ex).run();
    await env.DB.prepare(`INSERT INTO meta (k,v) VALUES ('origin',?1) ON CONFLICT(k) DO UPDATE SET v=?1`).bind(url.origin).run();
    return json({ ok: true });
  }
  if (path === '/api/done') { // 通知ボタンやアプリから「今日やった／休む」を連絡（声かけ通知を止めるため）
    if (typeof body.endpoint !== 'string') return json({ error: 'endpoint' }, 400);
    const col = body.kind === 'rest' ? 'last_rest' : 'last_done';
    if (!/^\d{4}-\d\d-\d\d$/.test(body.date || '')) return json({ error: 'date' }, 400);
    await env.DB.prepare(`UPDATE subs SET ${col}=?1, updated=?2 WHERE endpoint=?3`).bind(body.date, Date.now(), body.endpoint).run();
    return json({ ok: true });
  }
  if (path === '/api/unsubscribe') {
    if (typeof body.endpoint !== 'string') return json({ error: 'endpoint' }, 400);
    await env.DB.prepare('DELETE FROM subs WHERE endpoint=?1').bind(body.endpoint).run();
    return json({ ok: true });
  }
  if (path === '/api/calendar-test') { // 入力された非公開URLで予定が読めるか確認（保存はしない）
    if (!isCalendarUrl(body.calUrl)) return json({ ok: false, error: 'url' }, 400);
    try {
      const tz = typeof body.tz === 'string' ? body.tz : 'Asia/Tokyo';
      const ics = await fetchIcs(body.calUrl);
      const L = localNow(tz);
      return json({ ok: true, today: eventsOn(ics, L.date, tz).length, tomorrow: eventsOn(ics, addDay(L.date), tz).length });
    } catch (e) { return json({ ok: false, error: 'fetch' }, 200); }
  }
  if (path === '/api/agenda') { // アプリのホームに今日・明日の予定を出す（保存済みURLを使う）
    const row = await env.DB.prepare('SELECT tz,cal_url FROM subs WHERE endpoint=?1').bind(body.endpoint || '').first();
    if (!row || !row.cal_url) return json({ ok: false, error: 'none' });
    try {
      const ics = await fetchIcs(row.cal_url);
      const L = localNow(row.tz);
      return json({ ok: true, date: L.date, today: eventsOn(ics, L.date, row.tz).slice(0, 20), tomorrow: eventsOn(ics, addDay(L.date), row.tz).slice(0, 20) });
    } catch (e) { return json({ ok: false, error: 'fetch' }); }
  }
  if (path === '/api/test') {
    const row = await env.DB.prepare('SELECT * FROM subs WHERE endpoint=?1').bind(body.endpoint || '').first();
    if (!row) return json({ error: 'not subscribed' }, 404);
    const st = await sendPush(row, { kind: 'test', title: 'サーバーからのテスト通知', body: 'アプリを閉じていても、この通知が届きます 🎉' }, vapid(keys, url.origin));
    return json({ ok: st < 300, status: st });
  }
  return json({ error: 'not found' }, 404);
}

function vapid(keys, origin) {
  return { publicKey: keys.publicKey, privateJwk: keys.privateJwk, subject: origin || 'mailto:noreply@example.com' };
}

// 指定タイムゾーンでの現在の日付・曜日・分
function localNow(tz, now = new Date()) {
  let parts;
  try { parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(now); }
  catch { return localNow('Asia/Tokyo', now); }
  const g = t => parts.find(p => p.type === t).value;
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday'));
  return { date: `${g('year')}-${g('month')}-${g('day')}`, dow: wd, min: Number(g('hour')) * 60 + Number(g('minute')) };
}
const addDay = d => { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd + 1)).toISOString().slice(0, 10); };
async function fetchIcs(u) {
  const r = await fetch(u, { headers: { 'user-agent': 'ugoku-habit' }, cf: { cacheTtl: 300 } });
  if (!r.ok) throw new Error('ics ' + r.status);
  return await r.text();
}
// 予定通知の本文を作る
export function agendaPayload(row, events, which, L) {
  const days = JSON.parse(row.days || '[]');
  const isTomorrow = which === 'tomorrow';
  const dow = isTomorrow ? (L.dow + 1) % 7 : L.dow;
  const lines = events.slice(0, 6).map(e => `${e.hm || '終日'}　${e.title.slice(0, 30)}`);
  if (events.length > 6) lines.push(`ほか${events.length - 6}件`);
  if (row.behavior && days.includes(dow)) lines.push(`🏃 ${row.behavior}${row.minutes}分${row.cue_time ? `（${row.cue_time}ごろ）` : ''}`);
  const head = isTomorrow ? '明日の予定' : '今日の予定';
  return { kind: 'agenda', date: L.date, title: events.length ? `${head}（${events.length}件）` : `${head}はありません`, body: (lines.join('\n') || (isTomorrow ? 'ゆっくり休みましょう' : '動くチャンスの日です')) + (isTomorrow ? '' : '\n👆 タップして今日の調子を記録') };
}
const toMin = t => { const [a, b] = t.split(':').map(Number); return a * 60 + b; };
const WINDOW = 20; // 指定時刻から何分以内なら送るか（Cron の遅延・取りこぼし対策）

export function duePushes(row, now = new Date()) {
  const L = localNow(row.tz, now);
  const sent = JSON.parse(row.sent || '{}');
  const days = JSON.parse(row.days || '[]');
  const inWin = t => t && L.min >= toMin(t) && L.min < toMin(t) + WINDOW;
  const out = [];
  const settled = row.last_done === L.date || row.last_rest === L.date;
  if (days.includes(L.dow) && !settled) {
    if (inWin(row.cue_time) && sent.cue !== L.date)
      out.push({ key: 'cue', payload: { kind: 'cue', date: L.date, title: `もし「${row.anchor}」なら…`, body: `${row.behavior}を${row.minutes}分。しんどい日は「${row.mini}」だけでOK` } });
    else if (inWin(row.nudge_time) && sent.nudge !== L.date)
      out.push({ key: 'nudge', payload: { kind: 'nudge', date: L.date, title: '今日はまだ記録がありません', body: `ミニ版「${row.mini}」だけでも、連続記録はつながります` } });
  }
  if (row.cal_url && inWin(row.agenda_am) && sent.am !== L.date) out.push({ key: 'am', agenda: 'today' });
  if (row.cal_url && inWin(row.agenda_pm) && sent.pm !== L.date) out.push({ key: 'pm', agenda: 'tomorrow' });
  let exList = []; try { exList = JSON.parse(row.ex || '[]'); } catch { }
  for (const x of exList) {
    const E = EX_LINKS[x.id]; const key = 'ex_' + x.id;
    if (E && inWin(x.time) && sent[key] !== L.date) out.push({ key, payload: { kind: 'link', ex: x.id, url: E.url, date: L.date, title: E.title, body: E.body } });
  }
  if (row.review && L.dow === 0 && inWin('19:00') && sent.review !== L.date)
    out.push({ key: 'review', payload: { kind: 'review', date: L.date, title: '週のふり返りの時間です', body: '3分で今週をふり返り、来週のプランを整えましょう' } });
  return { L, sent, out };
}

async function runCron(env, now = new Date()) {
  const keys = await setup(env);
  const { results } = await env.DB.prepare(`SELECT * FROM subs WHERE cue_time!='' OR nudge_time!='' OR review=1 OR cal_url!='' OR ex!='[]'`).all();
  const originRow = await env.DB.prepare(`SELECT v FROM meta WHERE k='origin'`).first();
  const v = vapid(keys, originRow && originRow.v);
  let sentCount = 0;
  for (const row of results) {
    const { L, sent, out } = duePushes(row, now);
    if (!out.length) continue;
    for (const p of out) {
      if (p.agenda) {
        try {
          const ics = await fetchIcs(row.cal_url);
          const day = p.agenda === 'tomorrow' ? addDay(L.date) : L.date;
          p.payload = agendaPayload(row, eventsOn(ics, day, row.tz), p.agenda, L);
        } catch (e) { console.log('calendar fetch failed'); continue; }
      }
      let st = 0;
      try { st = await sendPush(row, p.payload, v, { topic: p.key }); } catch (e) { console.log('push error', e && e.message); }
      if (st === 404 || st === 410) { await env.DB.prepare('DELETE FROM subs WHERE endpoint=?1').bind(row.endpoint).run(); break; }
      if (st >= 200 && st < 300) { sent[p.key] = L.date; sentCount++; }
      else console.log('push status', st);
    }
    await env.DB.prepare('UPDATE subs SET sent=?1 WHERE endpoint=?2').bind(JSON.stringify(sent), row.endpoint).run();
  }
  return sentCount;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      try { return await handleApi(req, env, url); } catch (e) { return json({ error: 'server', detail: String(e && e.message) }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env, new Date(event.scheduledTime)));
  },
};
