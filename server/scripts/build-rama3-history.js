'use strict';

// ยอดขาย Shop พระรามสาม ย้อนหลังจาก Bplus หน้าร้าน (2026-12-19, ผู้ใช้ให้ไฟล์ "B-plus shop 2568") → db/data/shop-rama3-history.json
// ใช้แทน Choco POS ในช่วงก่อนสลับ (วันถัดจากวันสุดท้ายในไฟล์ = 1 ก.ย. 2569) — lib/rama3History.js · lib/chocoPos.js salesTotal
//   node scripts/build-rama3-history.js ["<path>\ยอดขาย_ทุกปี_2557-2569.xlsx"]
// อ่านแผ่น "สรุปรายวัน": วันที่ (ค.ศ.) · จำนวนบิล · ... · ยอดขายสุทธิ (บาท) = หน้าร้าน + ขายจากสำนักงาน − รับคืน (รวม VAT หักส่วนลด)
// ไฟล์นี้มีข้อมูล 18 ก.ค. 2557 – 31 ส.ค. 2569 (ตามหมายเหตุในไฟล์) · วันที่ไม่มีแถว = ร้านปิด/ไม่มีขาย นับเป็น 0

const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

const DEFAULT_SRC = path.join(process.env.USERPROFILE || '', 'OneDrive', 'เดสก์ท็อป', 'B-plus shop 2568', 'ยอดขาย_ทุกปี_2557-2569.xlsx');
const OUT = path.join(__dirname, '..', 'db', 'data', 'shop-rama3-history.json');

(async () => {
  const src = process.argv[2] || DEFAULT_SRC;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(src);
  const ws = wb.getWorksheet('สรุปรายวัน');
  if (!ws) throw new Error('ไม่พบแผ่น "สรุปรายวัน"');
  const head = Array.from(ws.getRow(1).values, (v) => String(v || '').trim()); // values เริ่มที่ index 1 (ช่อง 0 ว่าง)
  const col = (name) => { const i = head.findIndex((h) => h.startsWith(name)); if (i < 0) throw new Error(`ไม่พบคอลัมน์ "${name}"`); return i; };
  const cDate = col('วันที่'), cBills = col('จำนวนบิล'), cNet = col('ยอดขายสุทธิ');
  const days = {};
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const d = row.getCell(cDate).value;
    if (!(d instanceof Date)) return;
    const key = d.toISOString().slice(0, 10); // ExcelJS ให้วันที่เป็นเที่ยงคืน UTC
    days[key] = [Math.round(Number(row.getCell(cNet).value || 0) * 100) / 100, Number(row.getCell(cBills).value || 0)];
  });
  const keys = Object.keys(days).sort();
  if (!keys.length) throw new Error('ไม่มีข้อมูลรายวัน');
  // ช่วงที่ครอบคลุม: จากหมายเหตุในไฟล์ — วันแรกที่มีขาย ถึงสิ้นเดือนของวันสุดท้ายที่มีขาย
  const last = keys[keys.length - 1];
  const lastOfMonth = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const out = {
    _note: 'ยอดขายสุทธิรายวัน Shop พระรามสาม จาก Bplus หน้าร้าน (รวม VAT หักส่วนลด) — สร้างด้วย scripts/build-rama3-history.js · days: { "YYYY-MM-DD": [บาท, จำนวนบิล] }',
    _source: path.basename(src), _built: new Date().toISOString().slice(0, 10),
    first: keys[0], last: lastOfMonth, days: Object.fromEntries(keys.map((k) => [k, days[k]])),
  };
  fs.writeFileSync(OUT, JSON.stringify(out));
  const total = keys.reduce((a, k) => a + days[k][0], 0);
  console.log(`เขียน ${OUT}: ${keys.length} วัน (${out.first} – ${out.last}) รวม ${total.toLocaleString('en-US', { maximumFractionDigits: 2 })} บาท`);
})().catch((e) => { console.error(e.message); process.exit(1); });
