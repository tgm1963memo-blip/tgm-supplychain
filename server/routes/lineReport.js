'use strict';

// รายงาน LINE รายสัปดาห์ (2026-11-13) + รายวัน (2026-12-16) — 3 ส่วน:
//   webhookRouter  POST /api/line/webhook            (ไม่ต้องล็อกอิน · ตรวจลายเซ็น LINE) บันทึกกลุ่มที่บอทถูกเชิญเข้า/ออก
//   publicImage    GET  /public/line-reports/:token/:n.png  (ไม่ต้องล็อกอิน · token สุ่ม 128 บิต) ให้ LINE ดึงรูป
//   publicFile     GET  /public/line-reports/file/:token    (ไม่ต้องล็อกอิน · หมดอายุ 30 วัน) Excel สิ้นเดือน (2026-12-16)
//   adminRouter    /api/line_report/*                (admin/superadmin/report_admin) ดูตัวอย่าง / ส่งทดสอบ / เลือกรายงานต่อกลุ่ม / ตั้งเวลา / ประวัติ

const express = require('express');
const fs = require('fs');
const line = require('../lib/lineMessaging');
const { buildWeeklyReport } = require('../lib/weeklySalesReport');
const { buildDailyReport } = require('../lib/dailySalesReport');
const { reportHtml, dailyHtml, weeklyGroupHtml } = require('../lib/renderReportImage');
const { buildWeeklyGroupReport, applyChocoToGroupReport } = require('../lib/weeklyGroupReport');
const { applyChocoToReport } = require('../lib/chocoPos');
const { sendReport, imagePath, TARGET_COL } = require('../lib/lineWeeklyReport');
const sched = require('../lib/lineReportScheduler');
const monthly = require('../lib/monthlyReportFiles');
const { publicBaseUrl } = require('../lib/publicUrl');

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function webhookRouter(db) {
  const router = express.Router();
  // ต้องได้ body ดิบไว้ตรวจลายเซ็น — mount ก่อน express.json() ใน app.js
  router.post('/', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    if (!line.verifySignature(req.body, req.headers['x-line-signature'])) return res.status(401).json({ error: 'bad signature' });
    let events = [];
    try { events = JSON.parse(req.body.toString('utf8')).events || []; } catch { return res.status(400).json({ error: 'bad json' }); }
    res.json({ ok: true }); // ตอบ LINE ทันที (ต้องตอบภายในไม่กี่วินาที)
    for (const ev of events) {
      const src = ev.source || {};
      const id = src.groupId || src.roomId;
      // แชต 1:1 กับบอท (2026-12-07): พิมพ์ "id" → ตอบ userId กลับ ไว้ใส่ VPN_ALERT_LINE_TO (lib/vpnWatch.js) · ไม่บันทึกลง line_targets
      if (!id) {
        const text = ev.type === 'message' && ev.message?.type === 'text' ? String(ev.message.text || '').trim().toLowerCase() : '';
        if (src.userId && ev.replyToken && ['id', 'ไอดี', 'userid'].includes(text)) {
          line.replyMessages(ev.replyToken, [{ type: 'text', text: `LINE userId ของคุณ:\n${src.userId}` }])
            .catch((e) => console.error('[line] reply userId failed:', e.message));
        }
        continue;
      }
      try {
        const register = async (why) => {
          const name = src.groupId ? await line.groupName(src.groupId) : '';
          // เข้ากลุ่มใหม่ = ยังไม่ส่งรายงานใด จนกว่า admin จะเปิดในหน้าตั้งค่า
          db.prepare(`INSERT INTO line_targets (target_id, kind, name, active) VALUES (?, ?, ?, 0)
            ON CONFLICT(target_id) DO UPDATE SET name = excluded.name, left_at = NULL`).run(id, src.groupId ? 'group' : 'room', name);
          console.log(`[line] bot ${why} ${id} ${name}`);
        };
        if (ev.type === 'join') {
          await register('joined');
        } else if (ev.type === 'leave') {
          db.prepare(`UPDATE line_targets SET active = 0, daily_active = 0, monthly_active = 0, weekly_shop_active = 0, weekly_mt_active = 0, left_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE target_id = ?`).run(id);
          console.log(`[line] bot left ${id}`);
        } else if (ev.type === 'message') {
          // กันพลาด event join (2026-12-22): webhook ล่ม/ยังไม่ได้ตั้งตอนเชิญบอท → พิมพ์อะไรก็ได้ในกลุ่มก็บันทึกกลุ่มให้
          // ไม่แตะสถานะการส่งรายงานเดิม · กลุ่มที่มีอยู่และยังไม่ออกไม่ต้องเรียก LINE API ซ้ำ
          const row = db.prepare('SELECT left_at FROM line_targets WHERE target_id = ?').get(id);
          if (!row || row.left_at) await register('found via message in');
        }
      } catch (e) {
        console.error('[line] webhook event failed:', e.message);
      }
    }
  });
  return router;
}

function publicImage(req, res) {
  const p = imagePath(req.params.token, req.params.n);
  if (!p || !fs.existsSync(p)) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('png').sendFile(p);
}

// หน้าข้อความสั้นสำหรับผู้เปิดลิงก์จากไลน์ / ตัวอย่างสิ้นเดือน — lines ต้อง escape มาแล้ว
const notePage = (title, lines) => `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
  <style>body{font-family:'Noto Sans Thai',sans-serif;background:#F4F6F9;color:#14163A;padding:24px;line-height:1.7}main{background:#fff;border:1px solid #D9DCE8;border-radius:12px;padding:20px 24px;max-width:560px;margin:auto}p{margin:4px 0}</style></head>
  <body><main>${lines.map((l) => `<p>${l}</p>`).join('')}</main></body></html>`;

function publicFile(db) {
  return (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' });
    const f = monthly.findFile(db, req.params.token);
    if (!f) return res.status(410).type('html').send(notePage('ลิงก์หมดอายุ', ['<b>ลิงก์นี้หมดอายุแล้วหรือไม่ถูกต้อง</b>', 'ลิงก์ใช้ได้ 30 วันหลังส่ง ขอให้ผู้ดูแลระบบส่งรายงานเดือนนั้นใหม่']));
    res.download(f.path, f.filename, { cacheControl: false });
  };
}

function adminRouter(db) {
  const router = express.Router();
  const reportOf = (q) => {
    const r = String(q.report || 'weekly');
    if (!sched.REPORTS.includes(r)) throw Object.assign(new Error('ไม่รู้จักรายงานนี้'), { status: 400 });
    return r;
  };
  const range = (q, report) => {
    if (q.from || q.to) {
      const from = String(q.from || ''), to = String(q.to || '');
      if (!YMD_RE.test(from) || !YMD_RE.test(to) || from > to || (report === 'weekly' && from.slice(0, 4) !== to.slice(0, 4))) {
        throw Object.assign(new Error('วันที่ไม่ถูกต้อง — วันเริ่มต้องไม่เกินวันสิ้นสุด และรายสัปดาห์ต้องอยู่ในปีเดียวกัน'), { status: 400 });
      }
      return { from, to };
    }
    return sched.defaultRange(report);
  };
  const fail = (res, e) => res.status(e.status || 500).json({ error: e.message });

  // ช่วงที่จะส่งรอบถัดไป + สถานะการตั้งค่า
  router.get('/status', (req, res) => {
    res.json({
      configured: line.lineConfigured(),
      schedules: sched.listSchedules(db).map((s) => ({ ...s, next_range: sched.defaultRange(s.report, new Date(), s.days) })),
      public_url_set: !!process.env.PUBLIC_API_URL,
    });
  });

  // ตั้งวัน/เวลาส่ง — body { enabled?, days? [0-6], time? 'HH:MM' } · มีผลทันที
  router.patch('/schedules/:report', (req, res) => {
    try { sched.updateSchedule(db, req.params.report, req.body || {}, req.user?.uid || null); res.json({ ok: true }); } catch (e) { fail(res, e); }
  });

  // ตัวอย่างรายงานเป็นหน้า HTML (ตารางเดียวกับรูปที่ส่ง)
  router.get('/preview', async (req, res) => {
    try {
      const report = reportOf(req.query);
      const r = range(req.query, report);
      if (report === 'monthly') { // สร้างไฟล์จริง ลิงก์ตัวอย่างใช้ได้ 1 วัน
        const m = await monthly.createMonthlyFiles(db, r, { days: 1 });
        if (req.query.format === 'json') return res.json(m.rep);
        const base = publicBaseUrl();
        return res.type('html').send(notePage('ตัวอย่างรายงานสิ้นเดือน', [...monthly.summaryLines(m.rep), '',
          ...m.files.map((x) => `<a href="${base}/public/line-reports/file/${x.token}">${x.filename}</a>`), '',
          m.rep.unknown_customers ? `ลูกค้าที่ยังไม่อยู่ในมาสเตอร์ไฟล์ ${m.rep.unknown_customers} ราย (ดูแผ่น รายลูกค้า)` : '',
          m.rep.unknown_skus ? `สินค้าที่ไม่มีตัวแปลงกิโล ${m.rep.unknown_skus} รายการ (ดูแผ่น ตรวจตัวแปลง)` : '',
          'ลิงก์ตัวอย่างนี้ใช้ได้ 1 วัน'].filter(Boolean)));
      }
      if (report === 'weekly_shop' || report === 'weekly_mt') {
        const rep = await applyChocoToGroupReport(buildWeeklyGroupReport(db, { ...r, side: report.slice(7) }));
        return req.query.format === 'json' ? res.json(rep) : res.type('html').send(weeklyGroupHtml(rep));
      }
      const rep = report === 'daily' ? buildDailyReport(db, r) : await applyChocoToReport(buildWeeklyReport(db, r));
      if (req.query.format === 'json') return res.json(rep);
      res.type('html').send(report === 'daily' ? dailyHtml(rep) : reportHtml(rep));
    } catch (e) { fail(res, e); }
  });

  router.get('/targets', (req, res) => {
    res.json({ rows: db.prepare('SELECT * FROM line_targets ORDER BY left_at IS NOT NULL, joined_at DESC').all() });
  });
  router.patch('/targets/:id', (req, res) => {
    const b = req.body || {};
    const sets = [], vals = [];
    for (const col of Object.values(TARGET_COL)) if (b[col] !== undefined) { sets.push(`${col} = ?`); vals.push(b[col] ? 1 : 0); }
    if (typeof b.name === 'string') { sets.push('name = ?'); vals.push(b.name.trim().slice(0, 100)); }
    if (!sets.length) return res.status(400).json({ error: 'ไม่มีค่าที่จะแก้' });
    const r = db.prepare(`UPDATE line_targets SET ${sets.join(', ')}, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE target_id = ?`).run(...vals, req.user?.uid || null, req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'ไม่พบกลุ่มนี้' });
    res.json({ ok: true });
  });

  // ส่งทันที (ทดสอบ) — body { report?, from?, to?, target_id? } · target_id = ส่งเข้ากลุ่มเดียว (แม้ยังไม่เปิดใช้งาน)
  router.post('/send', async (req, res) => {
    try {
      const b = req.body || {};
      const report = reportOf(b);
      const r = range(b, report);
      let targets = null;
      if (b.target_id) {
        if (!db.prepare('SELECT 1 FROM line_targets WHERE target_id = ? AND left_at IS NULL').get(b.target_id)) return res.status(404).json({ error: 'ไม่พบกลุ่มนี้' });
        targets = [b.target_id];
      }
      res.json(await sendReport(db, { report, ...r, trigger: 'manual', user: req.user?.uid || null, targets }));
    } catch (e) { fail(res, e); }
  });

  router.get('/runs', (req, res) => {
    res.json({ rows: db.prepare('SELECT id, report, period_from, period_to, trigger, targets, status, error, created_by, created_at FROM line_report_runs ORDER BY id DESC LIMIT 30').all() });
  });

  return router;
}

module.exports = { webhookRouter, publicImage, publicFile, adminRouter };
