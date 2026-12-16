'use strict';

// ตั้งต้นข้อมูล Excel สิ้นเดือน (2026-12-16, lib/monthlySalesWorkbook.js) จากไฟล์ที่ฝ่ายขายทำมือ 2 ไฟล์:
//   "ยอดขายกิโลเดือน….xlsx" แผ่น Sheet2  → db/data/monthly-report-kg-factors.json  (ตัวแปลงจำนวน → กิโลกรัม ต่อรหัสสินค้า)
//   "ยอดขายเดือน… FULL.xlsx" แผ่น เทียบปี → db/data/monthly-report-history.json    (บาท/กิโล รายเดือนที่ผ่านมา คงตัวเลขตามไฟล์)
// เดือนที่อยู่ในไฟล์ประวัติใช้ตามไฟล์ เดือนหลังจากนั้นคำนวณจากระบบ
// รันใหม่: node scripts/build-monthly-report-seed.js <ไฟล์กิโล.xlsx> <ไฟล์ FULL.xlsx>  แล้ว restart service

const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { clean } = require('../lib/masterGroupSales');
const { HISTORY_ROWS } = require('../lib/monthlySalesWorkbook');

const [kiloSrc, fullSrc] = process.argv.slice(2);
if (!kiloSrc || !fullSrc) { console.error('ใช้: node scripts/build-monthly-report-seed.js <ไฟล์กิโล.xlsx> <ไฟล์ FULL.xlsx>'); process.exit(1); }
const DATA = path.join(__dirname, '..', 'db', 'data');
const MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const val = (v) => (v && typeof v === 'object' && !(v instanceof Date) ? ('result' in v ? v.result : v.richText ? v.richText.map((x) => x.text).join('') : null) : v);

async function sheet(file, name) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets.find((w) => w.name.trim() === name);
  if (!ws) throw new Error(`${path.basename(file)}: ไม่พบแผ่น ${name}`);
  return ws;
}

(async () => {
  const built = new Date().toISOString().slice(0, 10);
  // Sheet2: รหัสสินค้า | รายการ | รหัสลูกค้า | (คีย์) | ขายสุทธิ | หน่วยนับ | ลดหนี้ | ขายสุทธิ | ตัวแปลง | กิโล | กลุ่ม | ประเภท
  const k = await sheet(kiloSrc, 'Sheet2');
  const factors = {};
  k.eachRow((r, i) => {
    const sku = String(val(r.getCell(1).value) ?? '').trim(), unit = clean(val(r.getCell(6).value)), f = Number(val(r.getCell(9).value));
    if (i === 1 || !sku || !(f > 0)) return;
    if (factors[sku] && factors[sku][1] !== f) throw new Error(`สินค้า ${sku} มีตัวแปลงมากกว่า 1 ค่า (${factors[sku][1]}, ${f})`);
    factors[sku] = [unit, f];
  });
  if (!Object.keys(factors).length) throw new Error('ไม่พบตัวแปลงในแผ่น Sheet2');

  const y = await sheet(fullSrc, 'เทียบปี');
  const labelRow = new Map();
  y.eachRow((r, i) => { const l = clean(val(r.getCell(3).value)) || clean(val(r.getCell(2).value)); if (l && !labelRow.has(l)) labelRow.set(l, i); });
  const months = {};
  for (let c = 4; c <= y.columnCount; c += 8) {
    const m = MONTHS.indexOf(clean(val(y.getCell(1, c).value)));
    if (m < 0) break;
    for (const o of [0, 1]) {
      const ym = `${Number(val(y.getCell(2, c + o).value)) - 543}-${String(m + 1).padStart(2, '0')}`;
      const rows = {};
      for (const { key, label } of HISTORY_ROWS) {
        const row = labelRow.get(clean(label));
        if (!row) throw new Error(`เทียบปี: ไม่พบแถว ${label}`);
        const baht = Number(val(y.getCell(row, c + o).value)) || 0, kg = Number(val(y.getCell(row, c + o + 4).value)) || 0;
        if (baht || kg) rows[key] = [Math.round(baht * 100) / 100, Math.round(kg * 1000) / 1000];
      }
      if (Object.keys(rows).length) months[ym] = rows; // เดือนที่ยังไม่ถึงในไฟล์ = ว่าง
    }
  }
  fs.writeFileSync(path.join(DATA, 'monthly-report-kg-factors.json'), JSON.stringify({ _source: path.basename(kiloSrc), _built: built, factors }) + '\n');
  fs.writeFileSync(path.join(DATA, 'monthly-report-history.json'), JSON.stringify({ _source: path.basename(fullSrc), _built: built, months }) + '\n');
  const ms = Object.keys(months).sort();
  console.log(`ตัวแปลง ${Object.keys(factors).length} สินค้า · ประวัติ ${ms[0]}–${ms.at(-1)} (${ms.length} เดือน)`);
})().catch((e) => { console.error(e.message); process.exit(1); });
