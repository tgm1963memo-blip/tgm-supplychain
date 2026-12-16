'use strict';

// รายงาน LINE รายวัน "ยอดขายประจำวัน" (2026-12-16, ผู้ใช้ขอ — แทนตาราง pivot Excel ที่ฝ่ายขายทำมือ)
// ส่งจันทร์–ศุกร์ 10:00 ยอดบิลที่ลงวันที่วันนั้น (ฝ่ายขายเปิดบิลล่วงหน้า) · วันจันทร์รวมเสาร์–จันทร์ · บรรทัดท้าย = ยอดสะสมตั้งแต่วันที่ 1
// (คำนวณใหม่ทุกครั้ง จึงรวมบิล/ใบลดหนี้ที่คีย์ย้อนหลัง) · กติกายอดอยู่ใน lib/masterGroupSales.js · ตั้งค่าแถวที่ db/data/daily-report-config.json

const fs = require('fs');
const path = require('path');
const mgs = require('./masterGroupSales');

const CONFIG_PATH = path.join(__dirname, '..', 'db', 'data', 'daily-report-config.json');
const loadConfig = () => JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ช่วงของรายงานที่ส่งวัน today: อังคาร–เสาร์ = วันนั้น · อาทิตย์/จันทร์ = ตั้งแต่วันเสาร์
function dailyRange(today = new Date()) {
  const to = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const from = new Date(to);
  from.setDate(to.getDate() - ({ 1: 2, 0: 1 }[to.getDay()] || 0));
  return { from: ymd(from), to: ymd(to) };
}

// แยกช่วงที่คร่อมเดือนเป็นเดือนละส่วน — ยอดสะสมของแต่ละเดือนจะได้ถูกต้อง (เช่น เสาร์ 30 ม.ค. – จันทร์ 1 ก.พ.)
function splitByMonth(from, to) {
  const out = [];
  let a = from;
  while (a <= to) {
    const end = ymd(new Date(Number(a.slice(0, 4)), Number(a.slice(5, 7)), 0));
    const b = end < to ? end : to;
    out.push({ from: a, to: b });
    const n = new Date(Number(b.slice(0, 4)), Number(b.slice(5, 7)) - 1, Number(b.slice(8)) + 1);
    a = ymd(n);
  }
  return out;
}

// "15/12/69" · "12-14/12/69" (วันที่อยู่เดือนเดียวกันเสมอ)
function shortRange(from, to) {
  const d = (s) => Number(s.slice(8));
  return `${from === to ? d(to) : `${d(from)}-${d(to)}`}/${Number(to.slice(5, 7))}/${String(Number(to.slice(0, 4)) + 543).slice(2)}`;
}

function buildPart(db, cfg, classify, { from, to }) {
  const excluded = new Set((cfg.exclude || []).map((x) => `${x.type}|${mgs.clean(x.group)}`));
  const typeOf = (t) => (cfg.types.find((x) => x.match.includes(t)) || {}).label || null;
  const place = (code) => {
    const c = classify(code);
    const type = typeOf(c.type);
    return type && !excluded.has(`${type}|${c.group}`) ? { ...c, type } : null;
  };
  const opts = { consi: true, feeDocs: cfg.fee_docs !== false };
  const acc = new Map(cfg.types.map((t) => [t.label, new Map()]));
  const unknown = [];
  for (const [code, amount] of mgs.salesByCustomer(db, { from, to, ...opts })) {
    const p = place(code);
    if (!p) continue;
    const g = acc.get(p.type);
    g.set(p.group, (g.get(p.group) || 0) + amount);
    if (!p.known && Math.abs(amount) >= 0.005) unknown.push({ code, group: p.group, amount });
  }
  const sections = [...acc].map(([title, g]) => {
    const rows = [...g].map(([label, amount]) => ({ label, amount })).filter((r) => Math.abs(r.amount) >= 0.005).sort((a, b) => b.amount - a.amount);
    return { title, rows, total: rows.reduce((a, r) => a + r.amount, 0) };
  }).filter((s) => s.rows.length);
  const mtdFrom = `${to.slice(0, 7)}-01`;
  let mtd = 0;
  for (const [code, amount] of mgs.salesByCustomer(db, { from: mtdFrom, to, ...opts })) if (place(code)) mtd += amount;
  return {
    from, to, label: shortRange(from, to), mtd_label: shortRange(mtdFrom, to), sections,
    day_total: sections.reduce((a, s) => a + s.total, 0), mtd_total: mtd,
    unknown: unknown.sort((a, b) => b.amount - a.amount),
  };
}

// → { from, to, parts: [ส่วนละเดือน], empty } · empty = ไม่มีบิลในช่วงเลย (วันหยุด) ตัวตั้งเวลาจะไม่ส่ง
function buildDailyReport(db, { from, to }) {
  const cfg = loadConfig();
  const classify = mgs.classifier(db);
  const parts = splitByMonth(from, to).map((r) => buildPart(db, cfg, classify, r));
  return { report: 'daily', from, to, parts, empty: parts.every((p) => !p.sections.length), generated_at: new Date().toISOString() };
}

module.exports = { buildDailyReport, dailyRange, splitByMonth, shortRange };
