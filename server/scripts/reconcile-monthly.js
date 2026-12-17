'use strict';

// เทียบยอดบาท Excel สิ้นเดือน (lib/masterGroupSales.js) กับไฟล์ฝ่ายขาย "ยอดขายเดือน… FULL.xlsx" (2026-12-17) — อ่านอย่างเดียว
// รันบนเครื่องเซิร์ฟเวอร์ (ใช้ DB_PATH เดียวกับ service):
//   set DB_PATH=C:\TGM-Data\supplychain-db\tgm.db
//   node scripts/reconcile-monthly.js 2026-11 db/data/reconcile-full-2026-11.json reconcile-2026-11.txt   (ไฟล์ FULL แปลงเป็น JSON แล้ว)
//   สร้าง JSON จาก xlsx: node scripts/reconcile-monthly.js 2026-11 "<FULL.xlsx>" --export db/data/reconcile-full-2026-11.json
//   หรือ: node scripts/reconcile-monthly.js 2026-11 "..\Template\ยอดขายเดือนพฤศจิกายน 2569 FULL.xlsx" reconcile-2026-11.txt   (ชื่อไฟล์ .txt ท้ายสุด = เขียนผลลงไฟล์ UTF-8 — scripts/_outFile.js)
// แสดง: ยอดรหัสสินค้าที่ไม่นับ (ST001/ST002) แยกเล่มเอกสาร · บิล IT/IV รวม VAT เทียบก่อน VAT · ส่วนต่างรายกลุ่ม/รายลูกค้า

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
  console.log(`DB: ${DB_PATH}\nช่วง: ${from} .. ${to}\nรหัสสินค้าที่ไม่นับ: ${mgs.EXCLUDED_SKUS.join(', ')}\n`);

  // ── 1) รหัสสินค้าที่ไม่นับ อยู่ในเอกสารเล่มไหน ───────────────────────────
  const skus = JSON.stringify(mgs.EXCLUDED_SKUS);
  console.log('== บรรทัด ST ใน invoice_lines (ทุกเล่ม, ก่อน VAT) ==');
  for (const r of db.prepare(`SELECT company, UPPER(SUBSTR(TRIM(doc_num),1,2)) AS p, UPPER(TRIM(sku)) AS sku, MAX(sku_name) AS name,
      COUNT(*) AS n, SUM(line_value) AS v FROM invoice_lines WHERE doc_date >= ? AND doc_date <= ? AND UPPER(TRIM(sku)) IN (SELECT value FROM json_each(?))
      GROUP BY 1, 2, 3 ORDER BY v DESC`).all(from, to, skus)) {
    console.log(`  ${pad(r.company, 8)} ${pad(r.p, 3)} ${pad(r.sku, 6)} ${pad(r.name || '', 30)} ${String(r.n).padStart(5)} บรรทัด ${num(r.v)}`);
  }
  const cos = JSON.stringify(mgs.companiesOf(Number(ym.slice(0, 4))));
  const stSold = db.prepare(`SELECT SUM(amount) AS v FROM sales_lines_daily WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ?
    AND UPPER(TRIM(sku)) IN (SELECT value FROM json_each(?))`).get(cos, from, to, skus).v;
  const stRet = db.prepare(`SELECT SUM(ABS(amount)) AS v FROM sales_return_lines WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ?
    AND UPPER(TRIM(sku)) IN (SELECT value FROM json_each(?))`).get(cos, from, to, skus).v;
  console.log(`  ในบิลขายปกติ (sales_lines_daily): ${fmt(stSold)} · ลดหนี้ (sales_return_lines): ${fmt(stRet)}`);

  // ── 2) บิล IT/IV ──────────────────────────────────────────────────────────
  const fee = mgs.feeDocRows(db, { from, to });
  const sum = (k) => fee.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const signedTotal = fee.reduce((s, r) => s + (Number(r.total) || 0), 0);
  console.log(`\n== บิล IT/IV ${fee.length} ใบ (ไม่มีบรรทัด ${fee.filter((r) => !r.lines).length} ใบ) ==`);
  console.log(`  เดิม (TOTAL รวม VAT): ${fmt(signedTotal)}\n  ใหม่ (ก่อน VAT ไม่รวม ST): ${fmt(sum('net'))}\n  บรรทัด ST ในบิลเหล่านี้: ${fmt(sum('excluded'))}`);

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
