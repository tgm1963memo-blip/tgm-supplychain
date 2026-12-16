'use strict';

// ตั้งเวลาส่งรายงาน LINE จากหน้าเว็บ (2026-12-16) — ตาราง line_report_schedules ตรวจทุก 30 วินาที แก้แล้วมีผลทันทีไม่ต้อง restart
//   days: รายวัน/รายสัปดาห์ = วันในสัปดาห์ "1,2,3" (0 = อาทิตย์) · time = "HH:MM" เวลาเครื่อง (เวลาไทย)
// กติกา: ส่งวันละครั้งต่อรายงาน (last_run_date) · service เพิ่งเปิดหลังเวลาส่งไม่เกิน 60 นาที = ส่งตามหลัง เกินนั้นข้ามไป

const line = require('./lineMessaging');

const CATCH_UP_MIN = 60;
const REPORTS = ['daily', 'weekly'];
const DEFAULTS = { daily: { enabled: 1, days: '1,2,3,4,5', time: '10:00' }, weekly: { enabled: 0, days: '1', time: '08:30' } };
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const nowMin = (d) => d.getHours() * 60 + d.getMinutes();

// วันนี้เลยเวลาส่งไปแล้ว = ถือว่ารอบวันนี้ผ่านแล้ว (ตั้ง/แก้เวลาตอนสายต้องไม่ทำให้ส่งทันที หรือส่งซ้ำรอบที่ cron เดิมส่งไปแล้ว)
const passedToday = (time, now) => (nowMin(now) >= minutes(time) ? ymd(now) : null);

// สร้างแถวตั้งต้น — รายสัปดาห์ยึดค่าเดิมใน .env (WEEKLY_LINE_REPORT_ENABLED / _CRON "นาที ชั่วโมง * * วัน")
function ensureSchedules(db, env = process.env, now = new Date()) {
  const d = structuredClone(DEFAULTS);
  d.weekly.enabled = env.WEEKLY_LINE_REPORT_ENABLED === '1' ? 1 : 0;
  const m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+([0-6](?:,[0-6])*)$/.exec(String(env.WEEKLY_LINE_REPORT_CRON || '').trim());
  if (m) {
    const t = `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`;
    if (TIME_RE.test(t)) { d.weekly.time = t; d.weekly.days = m[3]; }
  }
  const ins = db.prepare('INSERT OR IGNORE INTO line_report_schedules (report, enabled, days, time, last_run_date) VALUES (?, ?, ?, ?, ?)');
  for (const r of REPORTS) ins.run(r, d[r].enabled, d[r].days, d[r].time, passedToday(d[r].time, now));
}

const listSchedules = (db) => db.prepare('SELECT report, enabled, days, time, last_run_date FROM line_report_schedules').all()
  .filter((r) => REPORTS.includes(r.report)).sort((a, b) => REPORTS.indexOf(a.report) - REPORTS.indexOf(b.report));

function updateSchedule(db, report, patch, user = null, now = new Date()) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  const cur = db.prepare('SELECT * FROM line_report_schedules WHERE report = ?').get(report);
  if (!cur || !REPORTS.includes(report)) throw Object.assign(new Error('ไม่พบรายงานนี้'), { status: 404 });
  const time = patch.time === undefined ? cur.time : String(patch.time);
  if (!TIME_RE.test(time)) throw bad('เวลาต้องเป็น HH:MM');
  let days = cur.days;
  if (patch.days !== undefined) {
    const list = [...new Set((Array.isArray(patch.days) ? patch.days : String(patch.days).split(',')).map(String))].sort();
    if (!list.length || list.some((x) => !/^[0-6]$/.test(x))) throw bad('เลือกวันที่จะส่งอย่างน้อย 1 วัน');
    days = list.join(',');
  }
  const enabled = patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0;
  // ส่งไปแล้ววันนี้ = คงไว้ (เลื่อนเวลาไปทีหลังไม่ส่งซ้ำ) · ยังไม่ส่งแต่เวลาใหม่ผ่านไปแล้ว = เริ่มรอบถัดไป
  const last = cur.last_run_date === ymd(now) ? cur.last_run_date : passedToday(time, now) || cur.last_run_date;
  db.prepare(`UPDATE line_report_schedules SET enabled = ?, days = ?, time = ?, last_run_date = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE report = ?`)
    .run(enabled, days, time, last, user, report);
}

// ถึงเวลาส่งหรือยัง
function isDue(s, now) {
  if (!s.enabled || s.last_run_date === ymd(now) || !s.days.split(',').includes(String(now.getDay()))) return false;
  const late = nowMin(now) - minutes(s.time);
  return late >= 0 && late <= CATCH_UP_MIN;
}

function defaultRange(report, now = new Date()) {
  return report === 'daily' ? require('./dailySalesReport').dailyRange(now) : require('./weeklySalesReport').reportRange(now);
}

// ทำรอบของรายงานหนึ่ง — ไม่มีกลุ่มติ๊กรับ / ไม่มีบิลในช่วง (วันหยุด) = ไม่ส่ง
async function runReport(db, report, { now = new Date(), beforeSend = null, sender = require('./lineWeeklyReport'), log = console } = {}) {
  if (!sender.activeTargets(db, report).length) { log.log(`[lineReport] ${report}: ไม่มีกลุ่มที่เปิดรับ — ข้าม`); return null; }
  const range = defaultRange(report, now);
  try {
    if (beforeSend) await beforeSend();
    if (report === 'daily' && require('./dailySalesReport').buildDailyReport(db, range).empty) { log.log(`[lineReport] daily ${range.from}..${range.to}: ไม่มีบิล — ข้าม`); return null; }
    const r = await sender.sendReport(db, { report, ...range, trigger: 'cron' });
    log.log(`[lineReport] ${report} sent ${r.from}..${r.to}:`, r.results.map((x) => `${x.target}=${x.ok ? 'ok' : x.error}`).join(', '));
    return r;
  } catch (e) {
    log.error(`[lineReport] ${report} failed:`, e.message);
    // ส่งไม่ถึงกลุ่มใดเลย sendReport บันทึกประวัติไว้แล้ว — บันทึกเพิ่มเฉพาะที่ล้มก่อนหน้านั้น
    if (!e.recorded) sender.recordFailure(db, { report, ...range, error: e.message });
    return null;
  }
}

// ตรวจ 1 รอบ: จอง last_run_date ก่อนเริ่มส่ง (กันส่งซ้ำถ้า restart กลางคัน) แล้วส่งทีละรายงาน
async function tick(db, opts = {}) {
  const now = opts.now || new Date();
  for (const s of listSchedules(db)) {
    if (!isDue(s, now)) continue;
    db.prepare('UPDATE line_report_schedules SET last_run_date = ? WHERE report = ?').run(ymd(now), s.report);
    await runReport(db, s.report, { ...opts, now });
  }
}

function startScheduler(db, { beforeSend } = {}) {
  ensureSchedules(db);
  console.log('[lineReport] ตารางส่ง:', listSchedules(db).map((s) => `${s.report}${s.enabled ? '' : '(ปิด)'} วัน ${s.days} ${s.time}`).join(' · '));
  let running = false;
  const timer = setInterval(async () => {
    if (running || !line.lineConfigured()) return;
    running = true;
    try { await tick(db, { beforeSend }); } catch (e) { console.error('[lineReport]', e.message); } finally { running = false; }
  }, 30 * 1000);
  timer.unref();
  return timer;
}

module.exports = { REPORTS, ensureSchedules, listSchedules, updateSchedule, isDue, defaultRange, runReport, tick, startScheduler };
