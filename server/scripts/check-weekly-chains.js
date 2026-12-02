'use strict';

// ตรวจยอดห้างรายเจ้าของรายงาน LINE รายสัปดาห์ (ตาราง 2) — แตกยอดเป็นรหัสลูกค้า × บริษัท × วันที่
// ใช้หาว่ายอดระบบต่างจาก Excel ฝ่ายขายตรงไหน (2026-12-01: วิลล่า / เดอะมอลล์ / อื่น ๆ พ.ย. 2569 ไม่ตรง)
// อ่านอย่างเดียว ไม่แก้ฐานข้อมูล
//
// รันบนเครื่องเซิร์ฟเวอร์ (ที่ server/):
//   node scripts/check-weekly-chains.js <path-ฐานข้อมูล> [from] [to] [คำค้นชื่อเครือ ...]
//   เช่น node scripts/check-weekly-chains.js C:\TGM-Data\tgm.db 2026-11-01 2026-11-30 Villa "The Mall" พีบีจี
// ไม่ใส่ path = ใช้ DB_PATH ใน environment · ไม่ใส่คำค้น = วิลล่า, เดอะมอลล์ และเครือที่ตกไปแถว "อื่น ๆ"
// ผลลัพธ์บันทึกที่ scripts/check-weekly-chains-output.txt ด้วย (ส่งไฟล์นี้กลับมาให้ตรวจได้เลย)

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
const dbPath = args[0] && !/^\d{4}-\d{2}-\d{2}$/.test(args[0]) ? args.shift() : process.env.DB_PATH;
if (!dbPath || !fs.existsSync(dbPath)) {
  console.error(`ไม่พบฐานข้อมูล: ${dbPath || '(ไม่ได้ระบุ)'}\nใส่ path ของ tgm.db ตัวที่เซิร์ฟเวอร์ใช้เป็นอาร์กิวเมนต์แรก`);
  console.error('ดู path ได้จาก: nssm get <ชื่อ service> AppEnvironmentExtra');
  process.exit(1);
}
const from = /^\d{4}-\d{2}-\d{2}$/.test(args[0] || '') ? args.shift() : '2026-11-01';
const to = /^\d{4}-\d{2}-\d{2}$/.test(args[0] || '') ? args.shift() : '2026-11-30';
const terms = args.length ? args : ['Villa', 'The Mall'];
const shiftYear = (s) => `${Number(s.slice(0, 4)) - 1}${s.slice(4)}`;
const lyFrom = shiftYear(from), lyTo = shiftYear(to);

const db = new DatabaseSync(dbPath, { readOnly: true });
const dashboardExec = require('../routes/dashboardExec');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'db', 'data', 'weekly-report-groups.json'), 'utf8'));

const out = [];
const log = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
const n = (x) => Math.round(Number(x) || 0).toLocaleString('en-US');
const norm = (s) => String(s || '').toLowerCase();

// ชุดเดียวกับ lib/weeklySalesReport.js ตาราง 2 (ไม่รวม TSS-NV + ไม่รวมเบเกอรี่)
const p = dashboardExec(db).execPayload({ from, to, no_nv: '1', no_bakery: '1' }, null, { scopeAll: true, allGroups: true });
const mallGroups = (p.groups || []).filter((g) => g.channel === 'mall' || g.channel === 'makro');

// เครือที่ไม่เข้าแถวไหนในรายการ → แถว "อื่น ๆ"
const allMatch = cfg.chain_groups.flatMap((s) => s.chains.flatMap((c) => c.match));
const rest = mallGroups.filter((g) => !allMatch.some((m) => norm(g.name).includes(norm(m))) && (Math.abs(g.ty_net) > 0.5 || Math.abs(g.ly_net) > 0.5));

log(`ฐานข้อมูล: ${dbPath}`);
log(`ช่วง: ${from} → ${to}  (ปีก่อน ${lyFrom} → ${lyTo})   ข้อมูลรายวันล่าสุด: ${p.last_d}`);
log('');

const names = new Map();
for (const t of ['bplus_customers']) {
  try { for (const r of db.prepare(`SELECT code, name FROM ${t}`).all()) names.set(r.code, String(r.name || '').replace(/\s+/g, ' ').trim()); } catch { /* ไม่มีตาราง */ }
}
try { for (const r of db.prepare('SELECT code, name FROM customers').all()) if (!names.has(r.code)) names.set(r.code, String(r.name || '').trim()); } catch { /* ไม่มีตาราง */ }

function dump(g) {
  log(`=== เครือ "${g.name}"  [${g.channel}]  ${g.codes.length} รหัส`);
  log(`    ยอดที่รายงานใช้:  ปีนี้ ${n(g.ty_net)}   ปีก่อน ${n(g.ly_net)}   (ฝากขาย CONSI ไม่นับ: ปีนี้ ${n(g.ty_consi)})`);
  const codes = JSON.stringify(g.codes);
  for (const [label, lo, hi] of [['ปีนี้', from, to], ['ปีก่อน', lyFrom, lyTo]]) {
    const rows = db.prepare(`SELECT company, cust_code, SUM(amount) a, SUM(invoice_count) bills FROM invoice_sales_daily
      WHERE d >= ? AND d <= ? AND cust_code IN (SELECT value FROM json_each(?)) GROUP BY company, cust_code ORDER BY company, a DESC`).all(lo, hi, codes);
    log(`    -- ${label} แยกบริษัท × รหัส (ยอดดิบจากใบกำกับรายวัน ก่อนหัก/สลับ):`);
    if (!rows.length) log('       (ไม่มี)');
    for (const r of rows) log(`       ${r.company.padEnd(7)} ${r.cust_code.padEnd(12)} ${n(r.a).padStart(12)}  ${String(r.bills).padStart(4)} บิล  ${names.get(r.cust_code) || ''}`);
  }
  // รายวันของปีนี้ — ดูบิลสรุปสิ้นเดือน / บิลที่ลงวันหลัง ๆ
  const days = db.prepare(`SELECT d, company, SUM(amount) a, SUM(invoice_count) bills FROM invoice_sales_daily
    WHERE d >= ? AND d <= ? AND cust_code IN (SELECT value FROM json_each(?)) GROUP BY d, company ORDER BY d, company`).all(from, to, codes);
  log('    -- ปีนี้ รายวัน × บริษัท:');
  for (const r of days) log(`       ${r.d}  ${r.company.padEnd(7)} ${n(r.a).padStart(12)}  ${String(r.bills).padStart(4)} บิล`);
  log('');
}

for (const term of terms) {
  const hits = mallGroups.filter((g) => norm(g.name).includes(norm(term)));
  if (!hits.length) log(`=== "${term}": ไม่พบเครือในหมวดห้าง/แม็คโคร\n`);
  hits.forEach(dump);
}
if (!args.length && rest.length) {
  log('##### เครือที่ตกไปแถว "อื่น ๆ" #####');
  rest.forEach(dump);
}

const file = path.join(__dirname, 'check-weekly-chains-output.txt');
fs.writeFileSync(file, out.join('\n'), 'utf8');
console.log(`\nบันทึกผลที่ ${file}`);
