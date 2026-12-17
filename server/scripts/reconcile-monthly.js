'use strict';

// เทียบยอดบาท Excel สิ้นเดือน (lib/masterGroupSales.js) กับไฟล์ฝ่ายขาย "ยอดขายเดือน… FULL.xlsx" (2026-12-17) — อ่านอย่างเดียว
// รันบนเครื่องเซิร์ฟเวอร์ (ใช้ DB_PATH เดียวกับ service):
//   $env:DB_PATH = "C:\TGM-Data\supplychain-db\tgm.db"
//   node scripts/reconcile-monthly.js 2026-11 db/data/reconcile-full-2026-11.json reconcile-2026-11.txt   (ไฟล์ FULL แปลงเป็น JSON แล้ว)
//   สร้าง JSON จาก xlsx: node scripts/reconcile-monthly.js 2026-11 "<FULL.xlsx>" --export db/data/reconcile-full-2026-11.json
//   หรือ: node scripts/reconcile-monthly.js 2026-11 "..\Template\ยอดขายเดือนพฤศจิกายน 2569 FULL.xlsx" reconcile-2026-11.txt   (ชื่อไฟล์ .txt ท้ายสุด = เขียนผลลงไฟล์ UTF-8 — scripts/_outFile.js)
// แสดง: ยอดลูกค้าที่ไม่นับ (ST-001/ST-002) ในฐานข้อมูล · ส่วนต่างรายกลุ่ม/รายลูกค้าเทียบ Sheet1 ของไฟล์ FULL

const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const { DB_PATH } = require('../db/init');
const mgs = require('../lib/masterGroupSales');

const [ym, fullPath] = require('./_outFile').useOutFile(process.argv.slice(2));
if (!/^\d{4}-\d{2}$/.test(ym || '') || !fullPath) {
  console.error('ใช้: node scripts/reconcile-monthly.js YYYY-MM <FULL.xlsx>');
  process.exit(1);
}
if (!require('fs').existsSync(fullPath)) {
  // *.xlsx อยู่ใน .gitignore — git pull ไม่ได้นำไฟล์ Template มาด้วย ต้อง copy ไปวางเอง
  console.error(`ไม่พบไฟล์ FULL: ${path.resolve(fullPath)}\n(ไฟล์ .xlsx ไม่อยู่ใน git — copy ไฟล์จากฝ่ายขายมาวางที่ path นี้ หรือระบุ path ที่ถูกต้อง)`);
  process.exit(1);
}
const from = `${ym}-01`;
const to = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).toISOString().slice(0, 10);
const fmt = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pad = (s, n) => String(s).padEnd(n).slice(0, n);
const num = (s, n = 16) => fmt(s).padStart(n);
const cellVal = (x) => (x && x.result !== undefined ? x.result : x && x.richText ? x.richText.map((t) => t.text).join('') : x);
const typeOf = (t) => (/^ชิม/.test(t) ? null : { ห้าง: 'ขายขาด', เอเย่น: 'ร้านค้าทั่วไป', ซุปเปอร์: 'ร้านค้าทั่วไป' }[t] || t);

// ไฟล์ .json = ผลจาก --export ด้านล่าง ({code: {amount, group, type}}) · commit ได้ (ไฟล์ .xlsx อยู่ใน .gitignore)
async function readFull(file) {
  if (/.json$/i.test(file)) return new Map(Object.entries(JSON.parse(require('fs').readFileSync(file, 'utf8')).customers));
  const out = new Map();
  const r = new ExcelJS.stream.xlsx.WorkbookReader(file, { sharedStrings: 'cache', worksheets: 'emit', styles: 'ignore', hyperlinks: 'ignore' });
  for await (const ws of r) {
    if (ws.name.trim() !== 'Sheet1') { for await (const _ of ws); continue; } // eslint-disable-line no-unused-vars
    for await (const row of ws) {
      const v = (row.values || []).map(cellVal);
      const code = mgs.clean(v[2]), amt = Number(v[4]);
      if (!code || code === 'รหัสลูกค้า' || !Number.isFinite(amt)) continue;
      const cur = out.get(code) || { amount: 0, group: mgs.clean(v[5]), type: mgs.clean(v[6]) };
      cur.amount += amt;
      out.set(code, cur);
    }
  }
  return out;
}

(async () => {
  // --export: แปลง Sheet1 ของไฟล์ FULL เป็น JSON (รันบนเครื่องที่มีไฟล์ xlsx) แล้วไม่แตะฐานข้อมูล
  const exp = process.argv.indexOf('--export');
  if (exp > 0) {
    const out = process.argv[exp + 1];
    const m = await readFull(fullPath);
    require('fs').writeFileSync(out, JSON.stringify({ _source: path.basename(fullPath), _built: new Date().toISOString().slice(0, 10), customers: Object.fromEntries(m) }) + '\n');
    console.log(`wrote ${m.size} customers → ${out}`);
    return;
  }
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  console.log(`DB: ${DB_PATH}
ช่วง: ${from} .. ${to}
ลูกค้าที่ไม่นับ: ${mgs.EXCLUDED_CUSTOMERS.join(', ')}
`);

  // ── 1) ยอดลูกค้าที่ไม่นับ (ST-001 จัดสินค้า / ST-002 จัดส่ง) ที่มีในฐานข้อมูล — ทุกบริษัท ──────────────
  const ex = JSON.stringify(mgs.EXCLUDED_CUSTOMERS);
  console.log('== ลูกค้าที่ไม่นับ ในฐานข้อมูล (ก่อนตัด) ==');
  const exRows = db.prepare(`SELECT company, UPPER(TRIM(cust_code)) AS c, SUM(amount) AS v, SUM(invoice_count) AS n FROM invoice_sales_daily
    WHERE d >= ? AND d <= ? AND UPPER(TRIM(cust_code)) IN (SELECT value FROM json_each(?)) GROUP BY 1, 2 ORDER BY 1, 2`).all(from, to, ex);
  if (!exRows.length) console.log('  invoice_sales_daily: ไม่มี');
  for (const r of exRows) console.log(`  invoice_sales_daily ${pad(r.company, 8)} ${pad(r.c, 8)} ${String(r.n).padStart(5)} ใบ ${num(r.v)}`);
  const exFee = db.prepare(`SELECT UPPER(TRIM(cust_code)) AS c, COUNT(*) AS n, SUM(total) AS v FROM invoice_heads WHERE doc_date >= ? AND doc_date <= ?
    AND UPPER(SUBSTR(TRIM(doc_num), 1, 2)) IN ('IT', 'IV') AND UPPER(TRIM(cust_code)) IN (SELECT value FROM json_each(?)) GROUP BY 1`).all(from, to, ex);
  for (const r of exFee) console.log(`  บิล IT/IV ${pad(r.c, 8)} ${String(r.n).padStart(5)} ใบ ${num(r.v)}`);
  console.log('  (ระบบไม่นับยอดเหล่านี้ใน Excel สิ้นเดือน / รายงานรายวัน — lib/masterGroupSales.js EXCLUDED_CUSTOMERS)');

  // ── 3) เทียบรายลูกค้า / รายกลุ่ม ───────────────────────────────────────────
  const full = await readFull(fullPath);
  const sys = mgs.salesByCustomer(db, { from, to });
  const classify = mgs.classifier(db);
  const codes = new Set([...full.keys(), ...sys.keys()]);
  const byGroup = new Map();
  const diffs = [];
  let tSys = 0, tFull = 0;
  for (const code of codes) {
    const c = classify(code), type = typeOf(c.type);
    const f = full.get(code);
    const fType = f ? typeOf(f.type) : null;
    const s = type ? sys.get(code) || 0 : 0;
    const x = f && fType ? f.amount : 0;
    if (Math.abs(s) < 0.005 && Math.abs(x) < 0.005) continue;
    tSys += s; tFull += x;
    const gk = `${type || fType || '-'} / ${c.group}`;
    const g = byGroup.get(gk) || { sys: 0, full: 0 };
    g.sys += s; g.full += x;
    byGroup.set(gk, g);
    if (Math.abs(s - x) >= 1) diffs.push({ code, group: gk, sys: s, full: x, d: s - x, fileGroup: f ? `${f.type} / ${f.group}` : '(ไม่มีในไฟล์)' });
  }
  console.log(`\n== รวมทั้งหมด (ไม่รวม ชิม/แถม) ==\n  ระบบ: ${fmt(tSys)}\n  ไฟล์: ${fmt(tFull)}\n  ต่าง: ${fmt(tSys - tFull)}`);
  console.log('\n== รายกลุ่ม (ต่าง ≥ 1 บาท) ==');
  for (const [k, g] of [...byGroup].sort((a, b) => Math.abs(b[1].sys - b[1].full) - Math.abs(a[1].sys - a[1].full))) {
    if (Math.abs(g.sys - g.full) < 1) continue;
    console.log(`  ${pad(k, 48)} ระบบ ${num(g.sys)} ไฟล์ ${num(g.full)} ต่าง ${num(g.sys - g.full, 14)}`);
  }
  console.log(`\n== รายลูกค้า (ต่าง ≥ 1 บาท, ${diffs.length} ราย — 80 อันดับแรก) ==`);
  for (const r of diffs.sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 80)) {
    console.log(`  ${pad(r.code, 12)} ระบบ ${num(r.sys, 14)} ไฟล์ ${num(r.full, 14)} ต่าง ${num(r.d, 13)}  ${r.group}${r.fileGroup !== r.group ? `  [ไฟล์: ${r.fileGroup}]` : ''}`);
  }
  db.close();
})().catch((e) => { console.error(e); process.exit(1); });
