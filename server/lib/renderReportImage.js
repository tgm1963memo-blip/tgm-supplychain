'use strict';

// วาดรายงานยอดขายรายสัปดาห์ (lib/weeklySalesReport.js) เป็นรูป PNG 4 รูปสำหรับส่ง LINE (2026-11-13)
// หน้าตาตามตาราง Excel เดิมของทีม (mockup ที่ผู้ใช้อนุมัติ) — HTML → PNG ด้วย Edge/Chrome ที่ติดตั้งในเครื่อง ผ่าน puppeteer-core
// (ไม่ดาวน์โหลด Chromium) · ตั้ง path เองได้ด้วย REPORT_BROWSER_PATH · ฟอนต์ไทยใช้ Leelawadee UI / Tahoma ที่มากับ Windows

const fs = require('fs');

// Chrome ก่อน (2026-11-16): Edge บนเครื่อง DB PC เปิดแบบ headless แล้วตัว launcher ออกทันที ทิ้ง process ลูกค้างไว้
// puppeteer จึงรายงาน "Failed to launch the browser process!" ทุกครั้ง (ทดสอบจริง) — Chrome เปิดได้ปกติ
const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
function browserPath() {
  const p = process.env.REPORT_BROWSER_PATH || BROWSER_CANDIDATES.find((x) => fs.existsSync(x));
  if (!p) throw new Error('ไม่พบ Edge/Chrome สำหรับวาดรูปรายงาน — ตั้ง REPORT_BROWSER_PATH ใน .env');
  return p;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (v, dp) => Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const num = (v, dp = 0) => (Math.abs(v) < 0.005 ? '–' : v < 0 ? `<span class="neg">(${fmt(v, dp)})</span>` : fmt(v, dp));
const pct = (ly, ty) => {
  if (Math.abs(ly) < 0.005 && ty > 0) return '<span class="new">ใหม่</span>';
  if (ly <= 0) return '–';
  const p = (ty - ly) / ly * 100;
  return p < 0 ? `<span class="neg">(${Math.abs(p).toFixed(2)}%)</span>` : `${p.toFixed(2)}%`;
};
const share = (v, total) => (total > 0 ? `${(v / total * 100).toFixed(1)}%` : '–');
const visible = (r) => Math.abs(r.ly) >= 0.005 || Math.abs(r.ty) >= 0.005;

const CSS = `
* { box-sizing: border-box; }
body { margin: 0; background: #fff; }
.sheet { background: #fff; color: #111; font-family: "Leelawadee UI", "Leelawadee", Tahoma, sans-serif; width: 760px; padding: 20px 20px 14px; font-size: 15px; }
h2 { margin: 0 0 2px; font-size: 19px; font-weight: 700; }
.sub { margin: 0 0 10px; font-size: 14px; color: #555; }
h3 { margin: 16px 0 6px; font-size: 16px; font-weight: 700; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { border: 1px solid #8a8a8a; padding: 5px 8px; }
th { background: #e2efda; font-weight: 700; text-align: center; font-size: 14px; }
td.n { text-align: right; white-space: nowrap; }
td.d { background: #fce4d6; }
th.d { background: #f8cbad; }
tr.tot td { background: #a9d08e; font-weight: 700; }
tr.tot td.d { background: #ffe699; }
tr.grp td { background: #f2f2f2; font-weight: 700; }
.neg { color: #c00000; }
.new { color: #1f5fbf; font-weight: 700; }
.small { font-size: 12px; color: #666; display: block; }
.note { color: #c00000; font-size: 13px; margin-right: 4px; }
td.g { font-weight: 700; white-space: nowrap; }
.foot { margin-top: 8px; font-size: 12px; color: #666; display: flex; justify-content: space-between; gap: 8px; }
`;

function sheets(rep) {
  const P = rep.ly_label, T = rep.label;
  const stamp = new Date(rep.generated_at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
  const foot = `<div class="foot"><span>ที่มา: ระบบ TSS Supply Chain (Express + Bplus)</span><span>สร้างเมื่อ ${esc(stamp)}</span></div>`;
  const diffCells = (r, dp = 0) => `<td class="n d">${num(r.ty - r.ly, dp)}</td><td class="n d">${pct(r.ly, r.ty)}</td>`;

  // 1) ช่องทาง
  const tot = rep.channels_total;
  const s1 = `<h2>สรุปยอดขาย ${esc(T)} ไม่รวมฝากขายสุทธิ</h2><p class="sub">เทียบ ${esc(P)}</p>
    <table><tr><th>ช่องทาง</th><th>${esc(P)}</th><th>สัดส่วน</th><th>${esc(T)}</th><th class="d">+/- บาท</th><th class="d">+/- %</th><th>สัดส่วน</th></tr>
    ${rep.channels.map((r) => `<tr><td><b>${esc(r.label)}</b>${r.detail ? `<span class="small">${esc(r.detail)}</span>` : ""}</td><td class="n">${num(r.ly)}</td><td class="n">${share(r.ly, tot.ly)}</td><td class="n">${num(r.ty)}</td>${diffCells(r)}<td class="n">${share(r.ty, tot.ty)}</td></tr>`).join('')}
    <tr class="tot"><td>รวม</td><td class="n">${num(tot.ly)}</td><td class="n">100%</td><td class="n">${num(tot.ty)}</td>${diffCells(tot)}<td class="n">100%</td></tr></table>
    <h3>Shop และ Online</h3>
    <table><tr><th></th><th>${esc(P)}</th><th>${esc(T)}</th><th class="d">+/- บาท</th><th class="d">% เพิ่ม/ลด</th></tr>
    ${rep.shops.map((r) => `<tr><td><b>${esc(r.label)}</b>${r.note ? `<span class="small">${esc(r.note)}</span>` : ''}</td><td class="n">${num(r.ly)}</td><td class="n">${num(r.ty)}</td>${diffCells(r)}</tr>`).join('')}</table>${foot}`;

  // 2) ห้างรายเจ้า
  const s2 = `<h2>ยอดขายห้างรายเจ้า (ไม่รวมฝากขาย)</h2><p class="sub">${esc(T)} เทียบ ${esc(P)}</p>
    ${rep.chains.map((sec) => `<h3>${esc(sec.title)}</h3>
      <table><tr><th style="width:38%">ห้าง</th><th>${esc(P)}</th><th>${esc(T)}</th><th class="d">+/- บาท</th><th class="d">% เพิ่ม/ลด</th></tr>
      ${sec.rows.filter((r) => r.always || visible(r)).map((r) => `<tr><td>${r.note ? `<span class="note">${esc(r.note)}</span>` : ''}${esc(r.label)}${r.detail ? `<span class="small">${esc(r.detail)}</span>` : ''}</td><td class="n">${num(r.ly)}</td><td class="n">${num(r.ty)}</td>${diffCells(r)}</tr>`).join('')}
      <tr class="tot"><td>รวม</td><td class="n">${num(sec.total.ly)}</td><td class="n">${num(sec.total.ty)}</td>${diffCells(sec.total)}</tr></table>`).join('')}${foot}`;

  // 3) ลูกค้ารับโอนจากออฟฟิศ
  const ot = rep.office_total;
  const s3 = `<h2>สรุปยอดขายสินค้าสุทธิ กลุ่มลูกค้ารับโอนจากออฟฟิศ</h2><p class="sub">โรงงาน TGM · ${esc(T)} เทียบ ${esc(P)}</p>
    <table><tr><th>#</th><th>รหัส</th><th>ชื่อลูกค้า</th><th>${esc(P)}</th><th>${esc(T)}</th><th class="d">+/- บาท</th><th class="d">%</th></tr>
    ${rep.office.map((r, i) => `<tr><td class="n">${i + 1}</td><td>${esc(r.code)}</td><td>${esc(r.label)}</td><td class="n">${num(r.ly, 2)}</td><td class="n">${num(r.ty, 2)}</td>${diffCells(r, 2)}</tr>`).join('')}
    <tr class="tot"><td colspan="3">รวมรายได้จากการขายสินค้าสุทธิ</td><td class="n">${num(ot.ly, 2)}</td><td class="n">${num(ot.ty, 2)}</td>${diffCells(ot, 2)}</tr></table>${foot}`;

  // 4) ลูกค้าโรงงานทั้งหมด — แบบ Excel (2026-11-25): ตารางเดียวเรียงตามยอดที่เพิ่มขึ้น + คอลัมน์ชื่อกลุ่มลูกค้าทุกแถว
  const ft = rep.factory_total;
  const frows = rep.factory_rows || rep.factory.flatMap((sec) => sec.rows.map((r) => ({ ...r, group: sec.title })));
  const s4 = `<h2>สรุปยอดขายสินค้าแยกตามกลุ่มลูกค้า</h2><p class="sub">โรงงาน TGM · ${esc(T)} เทียบ ${esc(P)}</p>
    <table><tr><th style="width:13%">ชื่อกลุ่มลูกค้า</th><th style="width:37%">ชื่อลูกค้า</th><th>${esc(P)}</th><th>${esc(T)}</th><th class="d">ปีนี้เพิ่ม(ลด)</th><th class="d">%</th></tr>
    ${frows.map((r) => `<tr><td class="g">${esc(r.group)}</td><td>${esc(r.label)}</td><td class="n">${num(r.ly, 2)}</td><td class="n">${num(r.ty, 2)}</td>${diffCells(r, 2)}</tr>`).join('')}
    <tr class="tot"><td colspan="2">รวม</td><td class="n">${num(ft.ly, 2)}</td><td class="n">${num(ft.ty, 2)}</td>${diffCells(ft, 2)}</tr></table>${foot}`;

  return [s1, s2, s3, s4];
}

// รายงานรายวัน (2026-12-16, lib/dailySalesReport.js) — หน้าตาตาม pivot Excel ของฝ่ายขาย · 1 รูปต่อ 1 ส่วน (ปกติมีส่วนเดียว คร่อมเดือน = 2)
const DAILY_CSS = `
.sheet.daily { width: 640px; }
.daily h2 { text-align: center; margin-bottom: 8px; }
.daily td:first-child { white-space: nowrap; }
.daily tr.sec td { background: #d8f0d0; font-weight: 700; }
.daily tr.sum td { background: #d8f0d0; font-weight: 700; font-size: 16px; }
`;
function dailySheets(rep) {
  const n2 = (v) => num(v, 2);
  const stamp = new Date(rep.generated_at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
  return rep.parts.map((p) => `<h2>ยอดขายประจำวัน ${esc(p.label)}</h2>
    <table><tr><th style="width:27%">ประเภท</th><th>กลุ่มลูกค้า</th><th style="width:28%">ยอดขายสุทธิ</th></tr>
    ${p.sections.map((s) => s.rows.map((r, i) => `<tr><td>${i ? '' : esc(s.title)}</td><td>${esc(r.label)}</td><td class="n">${n2(r.amount)}</td></tr>`).join('')
      + `<tr class="sec"><td colspan="2">${esc(s.title)} รวม</td><td class="n">${n2(s.total)}</td></tr>`).join('')}
    <tr class="sum"><td colspan="2">ยอดขายประจำวัน ${esc(p.label)}</td><td class="n">${n2(p.day_total)}</td></tr>
    <tr class="sum"><td colspan="2">ยอดขายประจำวัน ${esc(p.mtd_label)}</td><td class="n">${n2(p.mtd_total)}</td></tr></table>
    <div class="foot"><span>ที่มา: Express (TSS + ฝากขาย) ก่อน VAT หักใบลดหนี้</span><span>สร้างเมื่อ ${esc(stamp)}</span></div>`);
}
// ตัวอย่างในเว็บ — เพิ่มรายชื่อรหัสที่ยังไม่อยู่ในมาสเตอร์ไฟล์ (ไม่อยู่ในรูปที่ส่ง)
function dailyHtml(rep) {
  const unknown = rep.parts.flatMap((p) => p.unknown);
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>ยอดขายประจำวัน ${esc(rep.parts.map((p) => p.label).join(' , '))}</title><style>${CSS}${DAILY_CSS}
    body { background: #e9eef3; padding: 16px; } .sheet { margin: 0 auto 16px; box-shadow: 0 1px 3px rgba(0,0,0,.2); }</style></head>
    <body>${dailySheets(rep).map((s) => `<div class="sheet daily">${s}</div>`).join('')}
    ${unknown.length ? `<div class="sheet daily"><h3>รหัสที่ยังไม่อยู่ในมาสเตอร์ไฟล์ (ไม่แสดงในรูปที่ส่ง)</h3><table><tr><th>รหัส</th><th>นับไว้ในแถว</th><th>ยอด</th></tr>
      ${unknown.map((u) => `<tr><td>${esc(u.code)}</td><td>${esc(u.group)}</td><td class="n">${num(u.amount, 2)}</td></tr>`).join('')}</table></div>` : ''}</body></html>`;
}

// รายงานรายสัปดาห์ 2 ฉบับ (2026-12-18, lib/weeklyGroupReport.js) — ตารางแบบรายวัน แต่มี 2 คอลัมน์: สัปดาห์ / สะสมเดือน
const WGROUP_CSS = `
.sheet.wgroup { width: 860px; }
.wgroup h2 { text-align: center; margin-bottom: 2px; }
.wgroup .sub { text-align: center; }
.wgroup td:first-child { white-space: nowrap; }
.wgroup th .rg { display: block; font-weight: 400; font-size: 12px; color: #444; }
.wgroup td.n .p { display: block; font-size: 12px; color: #555; }
.wgroup td.n .p .neg { color: #c00000; }
.wgroup td.n.cur { background: #fff8e1; font-weight: 700; }
.wgroup tr.sec td { background: #d8f0d0; font-weight: 700; }
.wgroup tr.sec td.n.cur { background: #c6e6bb; }
.wgroup tr.sum td { background: #a9d08e; font-weight: 700; font-size: 16px; }
.wgroup tr.sum td.n.cur { background: #95c278; }
`;
// ยอดคอลัมน์เทียบ + % เพิ่ม/ลดของสัปดาห์นี้เทียบช่วงนั้น (บรรทัดเล็กใต้ยอด)
function wgCells(v, cols) {
  return cols.map((c) => (c.key === 'week'
    ? `<td class="n cur">${num(v.week, 2)}</td>`
    : `<td class="n">${num(v[c.key], 2)}<span class="p">${pct(v[c.key], v.week)}</span></td>`)).join('');
}
function weeklyGroupSheets(rep) {
  const stamp = new Date(rep.generated_at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
  const firstCol = rep.side === 'mt' ? 'ประเภท' : 'หมวด';
  return rep.parts.map((p) => {
    const cols = p.columns;
    return `<h2>ยอดขายรายสัปดาห์ · ${esc(rep.title)} ${esc(p.label)}</h2>
    <p class="sub">ยอดขายสุทธิ (บาท) · บรรทัดเล็กใต้ยอด = สัปดาห์นี้เพิ่ม/ลดเทียบช่วงนั้น</p>
    <table><tr><th style="width:15%">${firstCol}</th><th>กลุ่มลูกค้า</th>${cols.map((c) => `<th style="width:15%">${esc(c.name)}<span class="rg">${esc(c.label)}</span></th>`).join('')}</tr>
    ${p.sections.map((s) => s.rows.map((r, i) => `<tr><td>${i ? '' : esc(s.title)}</td><td>${esc(r.label)}</td>${wgCells(r.v, cols)}</tr>`).join('')
      + `<tr class="sec"><td colspan="2">${esc(s.title)} รวม</td>${wgCells(s.total, cols)}</tr>`).join('')}
    <tr class="sum"><td colspan="2">รวมกลุ่ม${esc(rep.title)}</td>${wgCells(p.total, cols)}</tr></table>
    <div class="foot"><span>ที่มา: Express (TSS + ฝากขาย) ก่อน VAT หักใบลดหนี้${rep.side === 'shop' ? ' · Shop โรงงานจาก Bplus' : ''}${rep.choco_note ? `<br>${esc(rep.choco_note)}` : ''}</span><span>สร้างเมื่อ ${esc(stamp)}</span></div>`;
  });
}
function weeklyGroupHtml(rep) {
  const unknown = rep.parts.flatMap((p) => p.unknown);
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>ยอดขายรายสัปดาห์ ${esc(rep.title)} ${esc(rep.parts.map((p) => p.label).join(' , '))}</title><style>${CSS}${WGROUP_CSS}
    body { background: #e9eef3; padding: 16px; } .sheet { margin: 0 auto 16px; box-shadow: 0 1px 3px rgba(0,0,0,.2); }</style></head>
    <body>${weeklyGroupSheets(rep).map((s) => `<div class="sheet wgroup">${s}</div>`).join('')}
    ${unknown.length ? `<div class="sheet wgroup"><h3>รหัสที่ยังไม่อยู่ในมาสเตอร์ไฟล์ (ไม่แสดงในรูปที่ส่ง) — ตั้งกลุ่มได้ที่หน้า "กลุ่มลูกค้ารายงานผู้บริหาร"</h3><table><tr><th>รหัส</th><th>นับไว้ในแถว</th><th>ยอดสัปดาห์</th></tr>
      ${unknown.map((u) => `<tr><td>${esc(u.code)}</td><td>${esc(u.group)}</td><td class="n">${num(u.amount, 2)}</td></tr>`).join('')}</table></div>` : ''}</body></html>`;
}

// หน้า HTML เดียวที่มีทั้ง 4 ตาราง (ใช้ดูตัวอย่างในเว็บ และเป็นต้นแบบตอนถ่ายรูป)
function reportHtml(rep) {
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>รายงานยอดขาย ${esc(rep.label)}</title><style>${CSS}
    body { background: #e9eef3; padding: 16px; } .sheet { margin: 0 auto 16px; box-shadow: 0 1px 3px rgba(0,0,0,.2); }</style></head>
    <body>${sheets(rep).map((s) => `<div class="sheet">${s}</div>`).join('')}</body></html>`;
}

// เปิดเบราว์เซอร์สำหรับวาดรูป
// FIXED (2026-11-16, ผู้ใช้แจ้ง "ส่งไม่สำเร็จ: Failed to launch the browser process!" ตอนกดส่งทดสอบจากหน้าเว็บ):
// เซิร์ฟเวอร์จริงรันเป็น Windows service ใต้บัญชี LocalSystem (session 0) — Edge/Chrome ไม่มีโปรไฟล์ผู้ใช้ให้เขียน
// และ sandbox ของ Chromium เปิดไม่ได้ใต้ SYSTEM จึงเปิดไม่ขึ้น (รันจาก terminal ของผู้ใช้ไม่เจอ)
// → ชี้ userDataDir ไปโฟลเดอร์ temp ของ process เอง + --no-sandbox (วาดเฉพาะ HTML ที่ระบบสร้างเอง ไม่เปิดเว็บภายนอก)
// และลองทุกเบราว์เซอร์ที่มีในเครื่องตามลำดับ (Edge บางรุ่นไม่ยอมรันใต้ SYSTEM แต่ Chrome รันได้) · ข้อความ error บอกทุกตัวที่ลอง
async function launchBrowser() {
  const os = require('os');
  const path = require('path');
  const puppeteer = require('puppeteer-core');
  const list = process.env.REPORT_BROWSER_PATH ? [process.env.REPORT_BROWSER_PATH] : BROWSER_CANDIDATES.filter((x) => fs.existsSync(x));
  if (!list.length) browserPath(); // โยน error "ไม่พบ Edge/Chrome"
  const errors = [];
  for (const executablePath of list) {
    // โฟลเดอร์โปรไฟล์ใหม่ทุกครั้ง แยกต่อเบราว์เซอร์ — ใช้โฟลเดอร์เดียวร่วมกัน Edge/Chrome แล้วเปิดไม่ขึ้น ("Settings version is not 1")
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgm-report-'));
    const cleanup = () => { try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ลบไม่ได้ไม่เป็นไร */ } };
    try {
      const browser = await puppeteer.launch({
        executablePath, headless: true, userDataDir,
        args: ['--no-first-run', '--disable-gpu', '--no-sandbox', '--disable-extensions', '--no-default-browser-check'],
      });
      // ลบหลังปิด 3 วินาที — ตอน disconnected Chrome ยังล็อกไฟล์ในโปรไฟล์อยู่ ลบทันทีไม่ออก
      browser.once('disconnected', () => setTimeout(cleanup, 3000).unref());
      return browser;
    } catch (e) {
      cleanup();
      errors.push(`${path.basename(executablePath)}: ${String(e.message || e).split('\n').slice(0, 6).join(' | ').slice(0, 500)}`);
    }
  }
  throw new Error(`เปิดเบราว์เซอร์สำหรับวาดรูปรายงานไม่ได้ — ${errors.join(' ; ')}`);
}

// ถ่ายรูปทีละแผ่น → Buffer PNG ตามลำดับ
async function shoot(list, { css = CSS, cls = '' } = {}) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 960, height: 600, deviceScaleFactor: 2 }); // ตารางรายสัปดาห์ 4 คอลัมน์กว้าง 860px
    const out = [];
    for (const s of list) {
      await page.setContent(`<!doctype html><html lang="th"><head><meta charset="utf-8"><style>${css}</style></head><body><div class="sheet ${cls}">${s}</div></body></html>`, { waitUntil: 'load' });
      const el = await page.$('.sheet');
      out.push(Buffer.from(await el.screenshot({ type: 'png' })));
    }
    return out;
  } finally {
    await browser.close();
  }
}

const renderReportPngs = (rep) => shoot(sheets(rep)); // รายสัปดาห์ 4 รูป
const renderDailyPngs = (rep) => shoot(dailySheets(rep), { css: CSS + DAILY_CSS, cls: 'daily' });
const renderWeeklyGroupPngs = (rep) => shoot(weeklyGroupSheets(rep), { css: CSS + WGROUP_CSS, cls: 'wgroup' });

module.exports = { reportHtml, renderReportPngs, dailyHtml, renderDailyPngs, weeklyGroupHtml, renderWeeklyGroupPngs, launchBrowser };
