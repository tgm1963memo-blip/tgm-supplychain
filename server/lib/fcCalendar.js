'use strict';

// ปฏิทิน Sales Forecast (2026-12-10, ผู้ใช้เลือก): สัปดาห์ = จันทร์–อาทิตย์, ครึ่งแรก จ.–พ. (a) ครึ่งหลัง พฤ.–อา. (b)
// ตัดที่ขอบเดือน — สัปดาห์ที่คร่อมเดือนเป็นของทั้งสองเดือนตามวันที่ตกในเดือนนั้น · เก็บยอดที่ระดับครึ่งสัปดาห์เท่านั้น
// (ยอดสัปดาห์ = ผลรวมสองครึ่ง) · key = "YYYY-MM-W{n}{a|b}" โดย W1 = สัปดาห์แรกที่มีวันในเดือน
const YM_RE = /^(\d{4})-(\d{2})$/;
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

function bucketsOfMonth(ym) {
  const m = YM_RE.exec(String(ym || ''));
  if (!m) throw new Error(`เดือนไม่ถูกต้อง: ${ym}`);
  const y = Number(m[1]), mo = Number(m[2]) - 1;
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const out = [];
  let week = 0, cur = null;
  for (let day = 1; day <= last; day++) {
    const d = new Date(Date.UTC(y, mo, day));
    const dow = d.getUTCDay(); // 0 = อาทิตย์
    if (day === 1 || dow === 1) week++;
    const half = dow >= 1 && dow <= 3 ? 'a' : 'b';
    const key = `${ym}-W${week}${half}`;
    if (!cur || cur.key !== key) {
      cur = { key, week, half, from: iso(d), to: iso(d), days: [] };
      out.push(cur);
    }
    cur.to = iso(d);
    cur.days.push({ date: iso(d), dow });
  }
  return out;
}

// น้ำหนักวันในสัปดาห์ตั้งต้นเมื่อไม่มีประวัติ: จ.–ส. = 1, อา. = 0 (วันทำงาน)
const DEFAULT_DOW = [0, 1, 1, 1, 1, 1, 1];

// ทศนิยมของยอด: จำนวนเต็มถ้ายอดรวมเป็นจำนวนเต็ม ไม่งั้น 2 ตำแหน่ง (เช่น กิโลกรัม)
const decimalsFor = total => (Number.isInteger(Number(total)) ? 0 : 2);

// ปัดแบบ largest remainder ให้ผลรวมเท่ากับ total พอดี
function apportion(total, weights, decimals) {
  const f = 10 ** decimals;
  const units = Math.round(total * f);
  const sumW = weights.reduce((a, b) => a + b, 0);
  if (!weights.length) return [];
  const w = sumW > 0 ? weights : weights.map(() => 1);
  const sw = sumW > 0 ? sumW : weights.length;
  const raw = w.map(x => (units * x) / sw);
  const base = raw.map(Math.floor);
  let left = units - base.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) base[order[k][1]]++;
  return base.map(x => x / f);
}

// แบ่งยอดเดือนลงครึ่งสัปดาห์
//   dowWeights: น้ำหนักตามวันในสัปดาห์ [อา..ส] (จากประวัติส่งของ) · holidays: Set ของวันที่ไม่ส่งของ
//   manual: { key: qty } ช่องที่ผู้ใช้แก้เอง — คงไว้ ส่วนที่เหลือแบ่งลงช่องอื่นตามน้ำหนัก
//   onlyKeys: จำกัดช่องที่รับยอด (เช่น แถวโปรโมชั่น = เฉพาะครึ่งสัปดาห์ในช่วงโปร)
// คืน { alloc: [{key, from, to, qty, is_manual}], error }
function splitMonth(total, ym, { dowWeights, holidays, manual = {}, onlyKeys = null, decimals } = {}) {
  const buckets = bucketsOfMonth(ym);
  const dw = Array.isArray(dowWeights) && dowWeights.length === 7 && dowWeights.some(x => x > 0) ? dowWeights : DEFAULT_DOW;
  const hol = holidays instanceof Set ? holidays : new Set(holidays || []);
  const dec = decimals ?? Math.max(decimalsFor(total), ...Object.values(manual).map(decimalsFor));
  const keys = new Set(buckets.map(b => b.key));
  for (const k of Object.keys(manual)) if (!keys.has(k)) return { alloc: [], error: `ช่อง ${k} ไม่อยู่ในเดือน ${ym}` };
  const fixed = Object.values(manual).reduce((a, b) => a + Number(b || 0), 0);
  const rest = Math.round((Number(total) - fixed) * 1e6) / 1e6;
  if (rest < 0) return { alloc: [], error: `ยอดที่แก้เอง (${fixed}) เกินยอดเดือน (${total})` };
  const free = buckets.filter(b => !(b.key in manual) && (!onlyKeys || onlyKeys.has(b.key)));
  const weightOf = b => b.days.reduce((s, d) => s + (hol.has(d.date) ? 0 : dw[d.dow]), 0);
  let weights = free.map(weightOf);
  if (!weights.some(x => x > 0)) weights = free.map(b => b.days.filter(d => !hol.has(d.date)).length);
  if (rest > 0 && !free.length) return { alloc: [], error: 'ไม่มีช่องว่างให้ลงยอดที่เหลือ' };
  const parts = free.length ? apportion(rest, weights, dec) : [];
  const byKey = new Map(free.map((b, i) => [b.key, parts[i]]));
  const alloc = buckets.map(b => ({
    key: b.key, from: b.from, to: b.to,
    qty: b.key in manual ? Number(manual[b.key]) : (byKey.get(b.key) || 0),
    is_manual: b.key in manual ? 1 : 0,
  }));
  return { alloc, error: null };
}

// ช่องครึ่งสัปดาห์ที่ทับช่วงวันที่ (ใช้กับแถวโปรโมชั่น)
function keysInRange(ym, from, to) {
  const out = new Set();
  for (const b of bucketsOfMonth(ym)) if ((!to || b.from <= to) && (!from || b.to >= from)) out.add(b.key);
  return out;
}

// เดือนก่อน/หลัง
function addMonths(ym, n) {
  const m = YM_RE.exec(ym);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

module.exports = { YM_RE, bucketsOfMonth, splitMonth, apportion, keysInRange, addMonths, DEFAULT_DOW, decimalsFor };
