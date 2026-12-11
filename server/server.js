require('dotenv').config();
const path = require('path');
const cron = require('node-cron');
const { Worker } = require('worker_threads');

const { openDb } = require('./db/init');
const { buildApp } = require('./app');
const { importPoFromEmail, imapConfigured } = require('./jobs/importPoFromEmail');

const PORT = process.env.PORT || 3000;
const DEFAULT_EXPRESS_SYNC_CRON = '*/15 * * * *';
const EXPRESS_SYNC_CRON = cron.validate(process.env.EXPRESS_SYNC_CRON || '')
  ? process.env.EXPRESS_SYNC_CRON
  : DEFAULT_EXPRESS_SYNC_CRON;

const db = openDb();

// The Express-DBF sync runs on its own worker thread (see jobs/syncWorker.js) — it can take
// 15-30+ seconds, and node:sqlite's DatabaseSync blocks whichever thread runs it. On the main
// thread that used to freeze the entire HTTP server for the whole window, every 5 minutes.
// (2026-12-11) worker ตายด้วย "JS heap out of memory" เป็นพัก ๆ ตั้งแต่ 2026-12-09 (เพดานเริ่มต้น ~4 GB — ข้อมูลขายโตจนชน)
// และเดิมสร้าง worker ครั้งเดียว: ตายแล้ว cron ส่งงานเข้า worker ที่ตายไป → syncRunning ค้าง true → sync หยุดจนกว่าจะรีสตาร์ท service
// แก้: เพิ่มเพดาน (SYNC_WORKER_HEAP_MB, ค่าเริ่ม 7168 · เครื่อง DB มี RAM 16 GB) + สร้าง worker ใหม่ทุกครั้งที่ตาย
const SYNC_WORKER_HEAP_MB = Number(process.env.SYNC_WORKER_HEAP_MB) || 7168;
let syncWorker;
let syncRunning = false;
// lastSyncNowCompletedAt (declared below, used by triggerSyncNow's cooldown) is bumped here too —
// FIXED (2026-09-13, /code-review): it used to only update inside triggerSyncNow's own one-off
// listeners, so a plain 5-minute CRON tick finishing left it stale. An admin calling
// /api/admin/sync_now moments after a cron tick finished would then pass both the syncRunning and
// cooldown checks and immediately kick off a second full sync back-to-back — reproducing the exact
// SQLITE_BUSY-risk outage SYNC_NOW_COOLDOWN_MS was added to prevent (see its comment below), just
// via a cron→admin sequence instead of admin→admin. Updating it on every 'done' message, regardless
// of who triggered the sync, closes that gap.
let shuttingDown = false;
function startSyncWorker() {
  const w = new Worker(path.join(__dirname, 'jobs', 'syncWorker.js'), { resourceLimits: { maxOldGenerationSizeMb: SYNC_WORKER_HEAP_MB } });
  w.on('message', (msg) => {
    if (msg === 'done') { syncRunning = false; lastSyncNowCompletedAt = Date.now(); }
  });
  w.on('error', (e) => {
    syncRunning = false;
    lastSyncNowCompletedAt = Date.now();
    console.error('[importFromExpress] sync worker crashed:', e.message);
    // รอบที่ตายกลางทางไม่ได้ปิดแถวใน sync_log — ปิดให้ ไม่งั้นค้าง "running" ตลอด
    try {
      db.prepare("UPDATE sync_log SET status = 'error', finished_at = ?, message = ? WHERE status = 'running'")
        .run(new Date().toISOString(), `sync worker crashed: ${e.message}`.slice(0, 500));
    } catch (err) { console.warn('[importFromExpress] mark crashed sync_log failed:', err.message); }
  });
  w.on('exit', (code) => {
    if (shuttingDown || w !== syncWorker) return;
    syncRunning = false;
    console.warn(`[importFromExpress] sync worker exited (code ${code}) — starting a new one`);
    syncWorker = startSyncWorker();
  });
  return w;
}
syncWorker = startSyncWorker();

// ADDED (2026-08-20, see app.js's /api/admin/sync_now route for why): lets an authenticated caller
// force a sync immediately instead of waiting for the next 5-minute cron tick — reuses the same
// worker/syncRunning flag as the cron below via one-off listeners (EventEmitter supports multiple
// listeners on the same event, so these don't conflict with the permanent pair registered above).
//
// SYNC_NOW_COOLDOWN_MS added 2026-08-27 (real production incident): the syncRunning check above
// only blocks an OVERLAPPING call, not a caller that retriggers the instant the previous run
// finishes. Live logs showed exactly that — hundreds of full sync cycles completing back-to-back
// with near-zero gap, each one's write transactions contending with every other request's session
// sliding-expiry UPDATE (middleware/auth.js) for SQLite's single-writer lock. Even with the 30s
// busy_timeout (db/init.js), enough requests landed mid-lock that the dashboard sat blank for
// minutes — a full production outage from an endpoint that's supposed to be a rare manual nudge.
// Root cause looked like a caller (tgm-wms's manual resync button, the only real caller per this
// route's comment in app.js) retrying in a tight loop; this cooldown makes that harmless regardless
// of what's calling it, without touching the normal 5-minute cron below (which never calls this
// function — it posts to the worker directly).
const SYNC_NOW_COOLDOWN_MS = 60_000;
let lastSyncNowCompletedAt = 0;
function triggerSyncNow() {
  return new Promise((resolve, reject) => {
    if (syncRunning) {
      reject(new Error('sync กำลังทำงานอยู่แล้ว กรุณารอสักครู่แล้วลองใหม่'));
      return;
    }
    const sinceLast = Date.now() - lastSyncNowCompletedAt;
    if (sinceLast < SYNC_NOW_COOLDOWN_MS) {
      const waitSec = Math.ceil((SYNC_NOW_COOLDOWN_MS - sinceLast) / 1000);
      reject(new Error(`เพิ่ง sync ด้วยตนเองไปเมื่อครู่นี้ กรุณารออีก ${waitSec} วินาทีก่อนลองใหม่`));
      return;
    }
    syncRunning = true;
    const onMessage = (msg) => {
      if (msg !== 'done') return;
      syncWorker.off('message', onMessage);
      syncWorker.off('error', onError);
      lastSyncNowCompletedAt = Date.now();
      resolve();
    };
    const onError = (e) => {
      syncWorker.off('message', onMessage);
      syncWorker.off('error', onError);
      lastSyncNowCompletedAt = Date.now();
      reject(e);
    };
    syncWorker.on('message', onMessage);
    syncWorker.on('error', onError);
    console.log('[importFromExpress] starting manual sync (admin-triggered via /api/admin/sync_now)');
    syncWorker.postMessage('run');
  });
}

// endpoint อ่านที่หนัก (Dashboard) คำนวณใน worker thread — ดู lib/readPool.js (2026-12-06, server ค้างตอน login)
const { createReadPool } = require('./lib/readPool');
const readPool = createReadPool({ size: Number(process.env.READ_WORKERS) || 2 });
const app = buildApp(db, { triggerSyncNow, readPool });

app.listen(PORT, () => {
  console.log(`[tgm-server] listening on port ${PORT}`);
});

// ตรวจ event loop ค้าง (2026-11-23, ผู้ใช้แจ้งเมนูโหลดช้า): SQLite แบบ sync ทำงานบน thread เดียว — คำขอหนักหนึ่งตัว
// ทำให้ทุกคนรอ · ถ้า timer 1 วิ ทำงานช้ากว่ากำหนดเกิน 1 วิ = server ค้าง → log ไว้ (คู่กับ [slow] ใน app.js)
{
  let last = Date.now();
  setInterval(() => {
    const now = Date.now(), lag = now - last - 1000;
    if (lag >= 1000) console.log(`[stall] event loop ค้าง ${lag}ms at=${new Date(now).toISOString()}`);
    last = now;
  }, 1000).unref();
}

// ใบเคาะ → Sales Forecast: กระทบยอดตอนเปิด server และทุก 10 นาที (กันกรณีที่ hook ใน app.js ตกหล่น) — lib/fcPromoSync.js
{
  const promoSync = require('./lib/fcPromoSync');
  const run = () => { try { const n = promoSync.reconcile(db, { log: console.warn }).length; if (n) console.log(`[fcPromoSync] synced ${n} ใบ`); } catch (e) { console.warn('[fcPromoSync]', e.message); } };
  setTimeout(run, 30 * 1000).unref();
  setInterval(run, 10 * 60 * 1000).unref();
}

// Every 5 minutes, 24/7 — pulls DBF data from Express into the local SQLite DB.
// See jobs/importFromExpress.js for the open question on which OESO.DOCSTAT values count as real sales.
console.log(`[importFromExpress] scheduled sync cron: ${EXPRESS_SYNC_CRON}`);
cron.schedule(EXPRESS_SYNC_CRON, () => {
  if (syncRunning) {
    console.warn('[importFromExpress] previous sync still running; skipping this tick');
    return;
  }
  syncRunning = true;
  console.log('[importFromExpress] starting scheduled sync');
  syncWorker.postMessage('run');
});

// PO-by-email import (2026-08-27) — plain async cron on the main thread, not a worker thread like
// the Express sync above: IMAP I/O is network-bound, not CPU/DatabaseSync-bound, so it doesn't block
// the event loop the way synchronous DBF parsing + SQLite writes do. Every 10 minutes; skipped
// entirely (imapConfigured() false) until PO_EMAIL_IMAP_* is set in .env.
let poEmailSyncRunning = false;
// (2026-10-26) login ไม่ผ่าน (AUTHENTICATE failed — รหัสผ่านใน .env ผิด/หมดอายุ ล้มมาตั้งแต่ 2026-08-28) → พัก 6 ชม.
// แทนการลองใหม่ทุก 10 นาที (~144 ครั้ง/วัน เสี่ยง mail server ล็อกบัญชี/บล็อก IP เครื่องนี้) · log ข้อความจาก server ด้วย
// ("Command failed" เฉย ๆ ไม่บอกสาเหตุ) · แก้รหัสผ่านแล้ว restart service = ลองทันที
const PO_EMAIL_AUTH_PAUSE_MS = 6 * 3600 * 1000;
let poEmailPausedUntil = 0;
async function runPoEmailSync() {
  if (poEmailSyncRunning || Date.now() < poEmailPausedUntil) return;
  poEmailSyncRunning = true;
  try { await importPoFromEmail(db); }
  catch (e) {
    const detail = [e.responseStatus, e.responseText].filter(Boolean).join(' ');
    if (e.authenticationFailed) {
      poEmailPausedUntil = Date.now() + PO_EMAIL_AUTH_PAUSE_MS;
      console.error(`[importPoFromEmail] login failed (${detail || e.message}) — ตรวจ PO_EMAIL_USER/PO_EMAIL_PASSWORD ใน .env · พัก 6 ชม.`);
    } else console.error('[importPoFromEmail] failed:', e.message, detail);
  }
  finally { poEmailSyncRunning = false; }
}
if (imapConfigured()) {
  cron.schedule('*/10 * * * *', runPoEmailSync);
  // run once shortly after boot too, instead of waiting up to 10 minutes for the first tick
  setTimeout(runPoEmailSync, 10_000);
} else {
  console.log('[importPoFromEmail] PO_EMAIL_IMAP_* not configured — email PO import disabled');
}

// รายงานยอดขายส่ง LINE ทุกวันจันทร์ 08:30 ยอดถึงวันจันทร์นั้น รวมบิลที่เปิดลงวันนั้น (2026-11-13; 2026-11-25 เปลี่ยนจากตัดถึงวันอาทิตย์, lib/lineWeeklyReport.js) — ปิดไว้จนกว่าจะตั้ง WEEKLY_LINE_REPORT_ENABLED=1
// ก่อนส่ง sync Express/Bplus 1 รอบให้บิลที่เปิดลงวันนี้เข้าครบ (sync ล้ม/กำลังรันอยู่ = ส่งด้วยข้อมูลที่มี)
// เวลาเครื่อง DB PC เป็นเวลาไทย จึงใช้เวลาเครื่องได้เลย
if (process.env.WEEKLY_LINE_REPORT_ENABLED === '1') {
  const LINE_CRON = cron.validate(process.env.WEEKLY_LINE_REPORT_CRON || '') ? process.env.WEEKLY_LINE_REPORT_CRON : '30 8 * * 1';
  let lineReportRunning = false;
  console.log(`[lineWeeklyReport] scheduled: ${LINE_CRON}`);
  cron.schedule(LINE_CRON, async () => {
    if (lineReportRunning) return;
    lineReportRunning = true;
    try {
      try { await triggerSyncNow(); } catch (e) { console.warn('[lineWeeklyReport] pre-send sync skipped:', e.message); }
      const { reportRange } = require('./lib/weeklySalesReport');
      const { sendWeeklyReport } = require('./lib/lineWeeklyReport');
      const r = await sendWeeklyReport(db, { ...reportRange(new Date()), trigger: 'cron' });
      console.log(`[lineWeeklyReport] sent ${r.from}..${r.to}:`, r.results.map((x) => `${x.target}=${x.ok ? 'ok' : x.error}`).join(', '));
    } catch (e) {
      console.error('[lineWeeklyReport] failed:', e.message);
    } finally {
      lineReportRunning = false;
    }
  });
}

// แจ้ง LINE เมื่อ VPN (FortiClient → Bplus) หลุดในเวลางาน (2026-12-07) — ดู lib/vpnWatch.js · VPN_WATCH=0 = ปิด
if (process.env.VPN_WATCH !== '0') require('./lib/vpnWatch').startVpnWatch();

process.on('SIGINT', () => {
  shuttingDown = true;
  syncWorker.terminate();
  readPool.close();
  db.close();
  process.exit(0);
});
