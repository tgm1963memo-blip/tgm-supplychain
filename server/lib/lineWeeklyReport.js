'use strict';

// ส่งรายงานยอดขายเข้ากลุ่ม LINE: รายสัปดาห์ + รายวัน (2026-12-16, lib/dailySalesReport.js) · เวลาส่งอยู่ใน lib/lineReportScheduler.js
// รายสัปดาห์ (2026-11-13, ผู้ใช้ขอ — ทุกวันจันทร์ ยอดรวมบิลลงวันจันทร์นั้น ตั้งแต่ 2026-11-25)
// ลำดับ: สร้างข้อมูล (lib/weeklySalesReport.js) → วาดรูป 4 รูป (lib/renderReportImage.js) → เก็บรูปไว้ให้ LINE ดึงทาง
// GET /public/line-reports/<token>/<n>.png → push ข้อความสรุป + รูป 4 รูป (รวม 5 ข้อความ = เพดานต่อครั้งของ LINE)
// สิ้นเดือน (2026-12-16, lib/monthlyReportFiles.js): ข้อความสรุป + ลิงก์ Excel 2 ไฟล์
// แต่ละกลุ่มเลือกรับรายงานได้แยกกัน: line_targets.active = รายสัปดาห์ · daily_active = รายวัน · monthly_active = สิ้นเดือน · บันทึกผลใน line_report_runs

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DB_PATH } = require('../db/init');
const { buildWeeklyReport } = require('./weeklySalesReport');
const { applyChocoToReport } = require('./chocoPos');
const { renderReportPngs, renderDailyPngs, renderWeeklyGroupPngs } = require('./renderReportImage');
const { buildWeeklyGroupReport, applyChocoToGroupReport } = require('./weeklyGroupReport');
const { buildDailyReport } = require('./dailySalesReport');
const { createMonthlyFiles, monthlyText } = require('./monthlyReportFiles');
const line = require('./lineMessaging');
const { publicBaseUrl } = require('./publicUrl');

// เก็บรูปไว้นอก repo (ข้างไฟล์ฐานข้อมูล) — โฟลเดอร์ repo อยู่ใน OneDrive · ลบรูปที่เก่ากว่า 120 วัน
const IMAGE_DIR = process.env.LINE_REPORT_IMAGE_DIR || path.join(path.dirname(DB_PATH), 'line-reports');
const KEEP_DAYS = 120;
// คอลัมน์ใน line_targets ที่บอกว่ากลุ่มรับรายงานชนิดนั้น (ค่าคงที่ ใช้ต่อ SQL ได้)
// weekly_shop / weekly_mt = รายสัปดาห์ 2 ฉบับ (ร้านค้า / ห้าง, 2026-12-18 lib/weeklyGroupReport.js)
const TARGET_COL = { weekly: 'active', daily: 'daily_active', monthly: 'monthly_active', weekly_shop: 'weekly_shop_active', weekly_mt: 'weekly_mt_active' };
const TOKEN_RE = /^[a-f0-9]{32}$/;

function imagePath(token, n) {
  if (!TOKEN_RE.test(String(token)) || !/^[1-4]$/.test(String(n))) return null;
  return path.join(IMAGE_DIR, `${token}-${n}.png`);
}

function cleanupOldImages() {
  try {
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    for (const f of fs.readdirSync(IMAGE_DIR)) {
      const p = path.join(IMAGE_DIR, f);
      if (/\.png$/.test(f) && fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch { /* ยังไม่มีโฟลเดอร์ */ }
}

const fmt = (v) => Math.round(v).toLocaleString('en-US');
const pctText = (ly, ty) => (ly > 0 ? `${ty >= ly ? '+' : '−'}${Math.abs((ty - ly) / ly * 100).toFixed(2)}%` : 'ใหม่');

function summaryText(rep) {
  const t = rep.channels_total;
  const d = t.ty - t.ly;
  const lines = [
    `📊 สรุปยอดขาย ${rep.label}`,
    `เทียบ ${rep.ly_label} (ไม่รวมฝากขาย)`,
    `${fmt(t.ty)} บาท`,
    `${d >= 0 ? '▲' : '▼'} ${fmt(Math.abs(d))} (${pctText(t.ly, t.ty)})`,
    '',
    ...rep.channels.map((c) => `${c.label} ${pctText(c.ly, c.ty)}`),
  ];
  const app = (process.env.APP_PUBLIC_URL || 'https://tss-supplychain.vercel.app').replace(/\/+$/, '');
  lines.push('', `ดูรายละเอียดในระบบ (Dashboard ผู้บริหาร): ${app}`);
  return lines.join('\n');
}

// เก็บรูปไว้ให้ LINE ดึง → { token, images: [ข้อความชนิดรูป] }
function storeImages(pngs) {
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  cleanupOldImages();
  const token = crypto.randomBytes(16).toString('hex');
  pngs.forEach((buf, i) => fs.writeFileSync(imagePath(token, i + 1), buf));
  const base = publicBaseUrl();
  const images = pngs.map((buf, i) => {
    const url = `${base}/public/line-reports/${token}/${i + 1}.png`;
    // preview ต้อง ≤ 1MB — รูปเราราว 150–300KB จึงใช้ไฟล์เดียวกัน
    return { type: 'image', originalContentUrl: url, previewImageUrl: url };
  });
  return { token, images };
}

// สร้างรูปและข้อความ (ไม่ส่ง) — คืน { rep, token, messages }
async function prepare(db, { from, to }) {
  const rep = await applyChocoToReport(buildWeeklyReport(db, { from, to }));
  const pngs = await renderReportPngs(rep);
  const { token, images } = storeImages(pngs);
  return { rep, token, messages: [{ type: 'text', text: summaryText(rep) }, ...images] };
}

const fmt2 = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function dailyText(rep) {
  return rep.parts.map((p) => [`📊 ยอดขายประจำวัน ${p.label}`, `${fmt2(p.day_total)} บาท`, `สะสม ${p.mtd_label}: ${fmt2(p.mtd_total)} บาท`].join('\n')).join('\n\n');
}
async function prepareDaily(db, { from, to }) {
  const rep = buildDailyReport(db, { from, to });
  if (rep.empty) throw Object.assign(new Error('ไม่มีบิลในช่วงวันที่นี้'), { status: 400 });
  if (rep.parts.length > 4) throw Object.assign(new Error('รายงานรายวันเลือกช่วงได้ไม่เกิน 4 เดือน'), { status: 400 });
  const { token, images } = storeImages(await renderDailyPngs(rep));
  return { rep, token, messages: [{ type: 'text', text: dailyText(rep) }, ...images] };
}

// ข้อความนำ: ยอดสัปดาห์นี้ + เพิ่ม/ลดเทียบ 3 ช่วง (ตัวเลขเต็มอยู่ในรูป)
function weeklyGroupText(rep) {
  return rep.parts.map((p) => [
    `📊 ยอดขายรายสัปดาห์ · ${rep.title} ${p.label}`,
    `${fmt2(p.total.week)} บาท`,
    ...p.columns.filter((c) => c.key !== 'week').map((c) => `เทียบ${c.name} (${c.label}) ${pctText(p.total[c.key], p.total.week)}`),
  ].join('\n')).join('\n\n');
}
const prepareWeeklyGroup = (side) => async (db, { from, to }) => {
  const rep = await applyChocoToGroupReport(buildWeeklyGroupReport(db, { from, to, side }));
  if (rep.empty) throw Object.assign(new Error('ไม่มียอดขายในช่วงวันที่นี้'), { status: 400 });
  if (rep.to > rep.from && (new Date(rep.to) - new Date(rep.from)) / 86400000 > 92) throw Object.assign(new Error('รายงานรายสัปดาห์เลือกช่วงได้ไม่เกิน 3 เดือน'), { status: 400 });
  const { token, images } = storeImages(await renderWeeklyGroupPngs(rep));
  return { rep, token, messages: [{ type: 'text', text: weeklyGroupText(rep) }, ...images] };
};

async function prepareMonthly(db, range) {
  const r = await createMonthlyFiles(db, range);
  return { rep: r.rep, token: r.files[0].token, messages: [{ type: 'text', text: monthlyText(r) }] };
}

// กลุ่มที่เปิดรับรายงานชนิดนี้
function activeTargets(db, report) {
  return db.prepare(`SELECT target_id FROM line_targets WHERE ${TARGET_COL[report]} = 1 AND left_at IS NULL`).all().map((r) => r.target_id);
}

const PREPARE = { weekly: prepare, daily: prepareDaily, monthly: prepareMonthly, weekly_shop: prepareWeeklyGroup('shop'), weekly_mt: prepareWeeklyGroup('mt') };

// ส่งรายงาน — targets ไม่ระบุ = ทุกกลุ่มที่เปิดรับรายงานชนิดนี้ · คืนสรุปผลต่อกลุ่ม
async function sendReport(db, { report = 'weekly', from, to, trigger = 'manual', user = null, targets = null }) {
  if (!line.lineConfigured()) throw new Error('ยังไม่ได้ตั้ง LINE_CHANNEL_ACCESS_TOKEN / LINE_CHANNEL_SECRET ใน .env');
  const list = targets || activeTargets(db, report);
  if (!list.length) throw new Error('ยังไม่มีกลุ่มไลน์ที่เปิดรับรายงาน — เชิญบอทเข้ากลุ่ม แล้วเปิดใช้งานในหน้าตั้งค่า');
  const { token, messages } = await PREPARE[report](db, { from, to });
  const results = [];
  for (const to of list) {
    try { await line.pushMessages(to, messages); results.push({ target: to, ok: true }); }
    catch (e) { results.push({ target: to, ok: false, error: e.message }); }
  }
  const failed = results.filter((r) => !r.ok);
  db.prepare(`INSERT INTO line_report_runs (report, period_from, period_to, token, trigger, targets, status, error, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(report, from, to, token, trigger, JSON.stringify(results),
    failed.length === 0 ? 'sent' : failed.length === results.length ? 'failed' : 'partial',
    failed.map((r) => `${r.target}: ${r.error}`).join('\n') || null, user);
  if (failed.length === results.length) throw Object.assign(new Error(`ส่งไม่สำเร็จ: ${failed[0].error}`), { recorded: true });
  return { report, from, to, token, results };
}

// บันทึกรอบอัตโนมัติที่ล้มก่อนถึงขั้นส่ง (เช่น วาดรูปไม่ได้) ให้เห็นในประวัติหน้าเว็บ
function recordFailure(db, { report, from, to, error }) {
  db.prepare(`INSERT INTO line_report_runs (report, period_from, period_to, token, trigger, targets, status, error)
    VALUES (?, ?, ?, ?, 'cron', '[]', 'failed', ?)`).run(report, from, to, crypto.randomBytes(16).toString('hex'), String(error).slice(0, 1000));
}

module.exports = { prepare, prepareDaily, sendReport, activeTargets, recordFailure, imagePath, IMAGE_DIR, TARGET_COL };
