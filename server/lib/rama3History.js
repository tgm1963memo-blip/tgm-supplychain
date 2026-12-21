'use strict';

// ยอดขาย Shop พระรามสาม ย้อนหลังจาก Bplus หน้าร้าน (2026-12-19) — ช่วงก่อนสลับไปใช้ Choco POS (lib/chocoPos.js posSwitch)
// ข้อมูล: db/data/shop-rama3-history.json (สร้างจาก Excel ด้วย scripts/build-rama3-history.js) · ไม่มีไฟล์ = ไม่มีข้อมูลย้อนหลัง (covered=false)

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'db', 'data', 'shop-rama3-history.json');
let cache = null;

function load() {
  if (cache) return cache;
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    cache = { first: j.first, last: j.last, days: Object.entries(j.days || {}).sort(([a], [b]) => (a < b ? -1 : 1)) };
  } catch { cache = { first: null, last: null, days: [] }; }
  return cache;
}

// ยอดบิลในช่วง from..to (YYYY-MM-DD รวมทั้งสองวัน) → { total, bills, covered } · covered = ทั้งช่วงอยู่ในช่วงที่ไฟล์มีข้อมูล
function salesTotal(from, to) {
  const h = load();
  let total = 0, bills = 0;
  for (const [d, [amt, n]] of h.days) {
    if (d < from) continue;
    if (d > to) break;
    total += amt; bills += n;
  }
  return { total, bills, covered: !!h.first && from >= h.first && to <= h.last };
}

module.exports = { salesTotal, load };
