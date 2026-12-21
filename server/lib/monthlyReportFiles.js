'use strict';

// ไฟล์ Excel สิ้นเดือน: สร้าง เก็บ และให้โหลดผ่านลิงก์ (2026-12-16) — เนื้อหาไฟล์อยู่ใน lib/monthlySalesWorkbook.js
// LINE แนบ .xlsx ไม่ได้ จึงส่งเป็นลิงก์ · ลิงก์ชี้หน้า report.html บน Vercel (vercel-deploy/build.js) ซึ่งรู้ที่อยู่ tunnel ล่าสุดเสมอ
// แล้วพาไปที่ GET /public/line-reports/file/<token> · token สุ่ม 128 บิต หมดอายุแล้วลบไฟล์

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { DB_PATH } = require('../db/init');
const choco = require('./chocoPos');
const { liveMonths, lastDay, monthTitle } = require('./monthlySalesWorkbook');

const DIR = process.env.LINE_REPORT_IMAGE_DIR || path.join(path.dirname(DB_PATH), 'line-reports');
const LINK_DAYS = 30;
const TOKEN_RE = /^[a-f0-9]{32}$/;
const WORKER_TIMEOUT_MS = 5 * 60 * 1000;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const filePath = (token) => path.join(DIR, `${token}.xlsx`);

// ลบไฟล์ที่ลิงก์หมดอายุแล้ว
function cleanupFiles(db, now = new Date()) {
  for (const { token } of db.prepare('SELECT token FROM line_report_files WHERE expires_at <= ?').all(now.toISOString())) {
    fs.rmSync(filePath(token), { force: true });
    db.prepare('DELETE FROM line_report_files WHERE token = ?').run(token);
  }
}

// token → { path, filename } หรือ null (ไม่พบ / หมดอายุ)
function findFile(db, token, now = new Date()) {
  if (!TOKEN_RE.test(String(token))) return null;
  const r = db.prepare('SELECT filename FROM line_report_files WHERE token = ? AND expires_at > ?').get(token, now.toISOString());
  return r && fs.existsSync(filePath(token)) ? { path: filePath(token), filename: r.filename } : null;
}

function fileUrl(token) {
  const app = (process.env.APP_PUBLIC_URL || 'https://tss-supplychain.vercel.app').replace(/\/+$/, '');
  // openExternalBrowser=1 ให้ LINE เปิดในเบราว์เซอร์ของเครื่อง — เบราว์เซอร์ในแอป LINE โหลดไฟล์ไม่ได้บางรุ่น
  return `${app}/report.html?f=${token}&openExternalBrowser=1`;
}

// ยอด Shop หน้าร้านต่อเดือนจาก Choco — ดึงช้า (หลายสิบวินาทีต่อเดือน) จึงเก็บเดือนที่ดึงหลังจบเดือนไว้ใช้ซ้ำ
// เดือนที่จบก่อนเริ่มใช้ Choco = ยอด Bplus หน้าร้านย้อนหลัง (2026-12-19, lib/rama3History.js) ไม่ต้องดึง · ดึงไม่ได้ = เว้นว่างในไฟล์ ไม่ทำให้รายงานล้ม
async function shopMonths(db, ym, now = new Date()) {
  const out = {}, need = [];
  for (const m of liveMonths(ym)) {
    if (!choco.needsChoco(lastDay(m))) { // ทั้งเดือนอยู่ก่อน Choco
      const h = require('./rama3History').salesTotal(`${m}-01`, lastDay(m));
      if (h.covered) out[m] = h.total;
      continue;
    }
    const c = db.prepare('SELECT amount FROM line_report_shop_months WHERE ym = ? AND substr(fetched_at, 1, 10) > ?').get(m, lastDay(m));
    if (c) out[m] = c.amount; else need.push(m);
  }
  if (!need.length || !choco.configured()) return out;
  try {
    const token = await choco.login();
    for (const m of need) {
      out[m] = (await choco.salesTotal(token, `${m}-01`, lastDay(m))).total;
      db.prepare('INSERT INTO line_report_shop_months (ym, amount, fetched_at) VALUES (?, ?, ?) ON CONFLICT(ym) DO UPDATE SET amount = excluded.amount, fetched_at = excluded.fetched_at')
        .run(m, out[m], now.toISOString());
    }
  } catch (e) { console.warn('[monthlyReport] Choco:', e.message); }
  return out;
}

function runWorker(workerData) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', 'jobs', 'monthlyReportWorker.js'), { workerData });
    const timer = setTimeout(() => { w.terminate(); reject(new Error('สร้างไฟล์ Excel นานเกิน 5 นาที')); }, WORKER_TIMEOUT_MS);
    let out = null;
    w.on('message', (m) => { out = m; });
    w.on('error', (e) => { clearTimeout(timer); reject(e); });
    w.on('exit', (code) => { clearTimeout(timer); if (out) resolve(out); else reject(new Error(`สร้างไฟล์ Excel ไม่สำเร็จ (exit ${code})`)); });
  });
}

// ช่วงวันที่จากหน้าเว็บ → เดือนเดียวที่จบแล้ว
function monthOf({ from, to }, now = new Date()) {
  const ym = from.slice(0, 7);
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (to.slice(0, 7) !== ym) throw bad('รายงานสิ้นเดือนเลือกได้ครั้งละ 1 เดือน');
  if (lastDay(ym) >= ymd(now)) throw bad('รายงานสิ้นเดือนทำได้เมื่อเดือนนั้นจบแล้ว');
  return ym;
}

// สร้าง 2 ไฟล์ + ลงทะเบียนลิงก์ → { rep, files: [{ token, filename }], expires } · build ฉีดได้ในเทสต์
async function createMonthlyFiles(db, range, { days = LINK_DAYS, now = new Date(), build = runWorker, shop = shopMonths } = {}) {
  const ym = monthOf(range, now);
  fs.mkdirSync(DIR, { recursive: true });
  cleanupFiles(db, now);
  const files = [`ยอดขายเดือน${monthTitle(ym)}.xlsx`, `ยอดขายกิโลเดือน${monthTitle(ym)}.xlsx`].map((filename) => ({ token: crypto.randomBytes(16).toString('hex'), filename }));
  const drop = () => files.forEach((x) => fs.rmSync(filePath(x.token), { force: true }));
  let rep;
  try { rep = await build({ ym, shop: await shop(db, ym, now), salesPath: filePath(files[0].token), kiloPath: filePath(files[1].token) }); } catch (e) { drop(); throw e; }
  if (rep.empty) { drop(); throw Object.assign(new Error('ไม่มียอดขายในเดือนนี้'), { status: 400 }); }
  const expires = new Date(now.getTime() + days * 86400000);
  for (const x of files) db.prepare('INSERT INTO line_report_files (token, filename, expires_at) VALUES (?, ?, ?)').run(x.token, x.filename, expires.toISOString());
  return { rep, files, expires };
}

const n0 = (v) => Math.round(v).toLocaleString('en-US');
const pct = (ly, ty) => (ly > 0 ? `${ty >= ly ? '▲ +' : '▼ −'}${Math.abs((ty - ly) / ly * 100).toFixed(2)}%` : 'ไม่มียอดปีก่อนให้เทียบ');
function summaryLines(rep) {
  const ly = Number(rep.ym.slice(0, 4)) + 542;
  return [
    `📗 สรุปยอดขายเดือน${rep.title}`,
    `ยอดขาย ${n0(rep.month.ty)} บาท (${pct(rep.month.ly, rep.month.ty)} จากปี ${ly})`,
    `น้ำหนัก ${n0(rep.month.ty_kg)} กก. (${pct(rep.month.ly_kg, rep.month.ty_kg)})`,
    ...(rep.months > 1 ? [`สะสม ${rep.months} เดือน ${n0(rep.ytd.ty)} บาท (${pct(rep.ytd.ly, rep.ytd.ty)})`] : []),
    'ไม่รวมไทย-เยอรมัน และ Shop/ใบกำกับ',
  ];
}
function monthlyText({ rep, files, expires }) {
  return [...summaryLines(rep), '', `ไฟล์ยอดขาย: ${fileUrl(files[0].token)}`, '', `ไฟล์กิโล: ${fileUrl(files[1].token)}`, '',
    `ลิงก์ใช้ได้ถึง ${expires.toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: 'numeric' })}`].join('\n');
}

module.exports = { createMonthlyFiles, cleanupFiles, findFile, fileUrl, monthlyText, summaryLines, monthOf };
