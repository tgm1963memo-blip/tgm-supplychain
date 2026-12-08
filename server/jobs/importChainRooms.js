'use strict';

// ยอดขายรายสาขาห้าง จากบริษัท "ห้อง SKU" ใน Express (2026-10-07, ผู้ใช้ขอ) — TOPS-53 / MAKRO / GOWHOLES
// ห้องเหล่านี้บันทึกยอดตามสาขาห้าง (เช่น 30-KK-0004 ท็อปส์บางรัก, 01-NB-0001 แม็คโครลาดพร้าว) ขณะที่ห้อง VAT (TSS/TGM)
// วางบิลเข้ารหัส DC/สำนักงานใหญ่ (30-PL, 30-PN …) ที่ส่วนใหญ่อยู่ใต้รหัส Sales ออฟฟิศ — ตรวจกับข้อมูลจริง ส.ค. 69:
// MAKRO ห้อง SKU 22.15 ล้าน ≈ ห้อง VAT DC 21.82 ล้าน
// กติกาที่ผู้ใช้ยืนยัน 2026-10-07:
//   · ไม่รวมในยอดบริษัท (ซ้ำกับห้อง VAT) — เก็บแยกตาราง chain_sales_* ไม่เขียนลง invoice_sales_*
//   · ใช้เฉพาะมุมมองราย Sales: แทนยอดรหัส DC ห้อง VAT ด้วยยอดรายสาขาที่จับคู่รหัส Sales ตามไฟล์ (lib/chainSales.js)
//   · ดึงตั้งแต่ 2025 · ห้อง SKU บันทึก SLMCOD เป็นชื่อคน (ชาญณรงค์/TSS/อนิตา) → เก็บไว้เป็น raw_slm อ้างอิงเท่านั้น
// ARTRN ของ TOPS-53 ใหญ่ ~1GB (2.5 ล้านแถวตั้งแต่ 2010) → อ่านเป็นชุด ทีละ 50,000 แถว และอ่านใหม่เฉพาะเมื่อไฟล์เปลี่ยน
// (mtime) และไม่ถี่กว่า CHAIN_SYNC_MIN_INTERVAL_MIN นาที (ค่าเริ่ม 60)
const fs = require('fs');
const path = require('path');
const { DBFFile } = require('dbffile');

const CHAINS = [
  { key: 'TOPS', company: 'TOPS-53' },
  { key: 'MAKRO', company: 'MAKRO' },
  { key: 'GO', company: 'GOWHOLES' },
];
const FROM_DATE = '2025-01-01';
const INVOICE_RECTYP = new Set(['0', '1', '3', '4', '5']); // กติกาเดียวกับ syncInvoiceSales (5 = ลดหนี้ ติดลบ)
const MIN_INTERVAL_MS = (Number(process.env.CHAIN_SYNC_MIN_INTERVAL_MIN) || 60) * 60 * 1000;
const OPTS = { encoding: 'cp874', readMode: 'loose' };

function findFile(folder, baseName) {
  try {
    const hit = fs.readdirSync(folder).find((f) => f.toUpperCase() === baseName.toUpperCase());
    return hit ? path.join(folder, hit) : null;
  } catch { return null; }
}
const iso = (d) => (d instanceof Date && !isNaN(d) ? d.toISOString().slice(0, 10) : null);
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

async function syncChain(db, root, chain) {
  const folder = path.join(root, chain.company);
  const file = findFile(folder, 'ARTRN.DBF');
  if (!file) return 0;
  const source = `chain/${chain.company}/ARTRN.DBF`;
  const mtimeMs = fs.statSync(file).mtimeMs;
  const prev = db.prepare('SELECT mtime_ms, synced_at FROM sync_file_state WHERE source = ?').get(source);
  // ยังไม่มีใบกำกับของห้องนี้ (ตาราง chain_invoices เพิ่ม 2026-12-08) = อ่านใหม่ครั้งแรกแม้ไฟล์ไม่เปลี่ยน
  const noDocs = !db.prepare('SELECT 1 FROM chain_invoices WHERE chain = ? LIMIT 1').get(chain.key);
  if (!noDocs && prev && prev.mtime_ms === mtimeMs) return 0;
  if (!noDocs && prev && prev.synced_at && Date.now() - Date.parse(prev.synced_at) < MIN_INTERVAL_MS) return 0;

  const dbf = await DBFFile.open(file, OPTS);
  if (!dbf.recordCount) return 0; // share หลุดกลางรอบ = 0 แถว → ข้าม ไม่ลบของเดิม
  const monthly = new Map(), daily = new Map();
  const heads = new Map(); // เลขที่ใบ → หัวใบ (หน้าดูใบกำกับของสาขาห้าง — chain_invoices)
  for (;;) {
    const recs = await dbf.readRecords(50000);
    if (!recs.length) break;
    for (const r of recs) {
      if (!INVOICE_RECTYP.has(r.RECTYP)) continue;
      const d = iso(r.DOCDAT);
      if (!d || d < FROM_DATE) continue;
      const cust = clean(r.CUSCOD) || '(none)';
      const raw = clean(r.SLMCOD);
      const v = (r.RECTYP === '5' ? -1 : 1) * (Number(r.NETVAL) || 0);
      const doc = clean(r.DOCNUM);
      if (doc) heads.set(doc, { d, cust, rectyp: r.RECTYP, amount: v, total: (r.RECTYP === '5' ? -1 : 1) * (Number(r.NETAMT) || 0) });
      for (const [map, key] of [[monthly, `${d.slice(0, 7)}\u0001${cust}\u0001${raw}`], [daily, `${d}\u0001${cust}\u0001${raw}`]]) {
        const cur = map.get(key) || { amount: 0, n: 0 };
        cur.amount += v;
        if (r.RECTYP !== '5') cur.n += 1;
        map.set(key, cur);
      }
    }
  }
  // ชื่อสาขาจาก ARMAS ของห้องนั้น (รหัสสาขาห้องเหล่านี้ไม่มีใน customers ของห้อง VAT)
  let custs = [];
  const armas = findFile(folder, 'ARMAS.DBF');
  if (armas) {
    try { custs = await (await DBFFile.open(armas, OPTS)).readRecords(); } catch (e) { console.warn(`[chainRooms] ${chain.company} ARMAS: ${e.message}`); }
  }
  // รายการสินค้าของใบ (STCRD) เฉพาะใบที่อยู่ใน heads · อ่านไม่ได้/0 แถว = ไม่แตะใบกำกับเดิม (ยอดรวมยังเขียนตามปกติ)
  let lines = null;
  const stcrd = findFile(folder, 'STCRD.DBF');
  if (stcrd) {
    try {
      const sf = await DBFFile.open(stcrd, OPTS);
      if (sf.recordCount) {
        lines = [];
        for (;;) {
          const recs = await sf.readRecords(50000);
          if (!recs.length) break;
          for (const r of recs) {
            const doc = clean(r.DOCNUM), h = heads.get(doc), sku = clean(r.STKCOD);
            if (!h || !sku) continue;
            const sign = h.rectyp === '5' ? -1 : 1;
            lines.push([chain.key, doc, clean(r.SEQNUM), sku, clean(r.STKDES), Math.abs(Number(r.XTRNQTY) || Number(r.TRNQTY) || 0), clean(r.TQUCOD), sign * Math.abs(Number(r.TRNVAL) || 0)]);
          }
        }
      }
    } catch (e) { lines = null; console.warn(`[chainRooms] ${chain.company} STCRD: ${e.message}`); }
  }
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM chain_sales_monthly WHERE chain = ?').run(chain.key);
    db.prepare('DELETE FROM chain_sales_daily WHERE chain = ?').run(chain.key);
    const im = db.prepare('INSERT INTO chain_sales_monthly (chain, ym, cust_code, raw_slm, amount, invoice_count) VALUES (?, ?, ?, ?, ?, ?)');
    const idy = db.prepare('INSERT INTO chain_sales_daily (chain, d, cust_code, raw_slm, amount, invoice_count) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [k, v] of monthly) { const [p, c, s] = k.split('\u0001'); im.run(chain.key, p, c, s, v.amount, v.n); }
    for (const [k, v] of daily) { const [p, c, s] = k.split('\u0001'); idy.run(chain.key, p, c, s, v.amount, v.n); }
    if (custs.length) {
      const uc = db.prepare(`INSERT INTO chain_customers (code, chain, name, raw_slm, updated_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ON CONFLICT(code) DO UPDATE SET chain = excluded.chain, name = excluded.name, raw_slm = excluded.raw_slm, updated_at = excluded.updated_at`);
      // เฉพาะรหัสที่มียอดในห้องนี้จริง (2026-10-07 แก้บั๊ก): ARMAS ของห้อง MAKRO มีรหัสสาขา Tops (30-TS/30-KK/30-TG …) ด้วย
      // เดิมเขียนทุกรหัส → ห้อง MAKRO ที่ดึงทีหลังทับสาขา Tops เป็นเครือ Makro (Dashboard รายพนักงานขายเห็น Makro ทั้งที่เป็นยอด Tops)
      const sold = new Set([...monthly.keys()].map((k) => k.split('\u0001')[1]));
      for (const c of custs) { const code = clean(c.CUSCOD); if (code && sold.has(code)) uc.run(code, chain.key, clean(c.CUSNAM), clean(c.SLMCOD)); }
    }
    db.prepare(`INSERT INTO sync_file_state (source, mtime_ms, synced_at) VALUES (?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET mtime_ms = excluded.mtime_ms, synced_at = excluded.synced_at`).run(source, mtimeMs, new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  if (lines) writeDocs(db, chain.key, heads, lines);
  console.log(`[chainRooms] ${chain.company}: ${monthly.size} monthly rows, ${daily.size} daily rows, ${custs.length} customers, ${heads.size} invoices, ${lines ? lines.length : '-'} lines`);
  return monthly.size;
}

// ใบกำกับ + รายการสินค้าของห้อง — ลบของเดิมของห้องแล้วเขียนใหม่เป็นชุดละ 5,000 แถวต่อ transaction
// (ห้อง TOPS มีหลายแสนบรรทัด — transaction เดียวทำให้คำขออื่นของ server รอ เหมือนปัญหา invoices 2026-12-07)
const DOC_CHUNK = 5000;
function writeDocs(db, key, heads, lines) {
  const runChunks = (rows, stmt) => {
    for (let i = 0; i < rows.length; i += DOC_CHUNK) {
      db.exec('BEGIN');
      try { for (const r of rows.slice(i, i + DOC_CHUNK)) stmt.run(...r); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
  };
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM chain_invoices WHERE chain = ?').run(key);
    db.prepare('DELETE FROM chain_invoice_lines WHERE chain = ?').run(key);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  runChunks([...heads].map(([doc, h]) => [key, doc, h.d, h.cust, h.rectyp, h.amount, h.total]),
    db.prepare('INSERT OR REPLACE INTO chain_invoices (chain, doc_num, doc_date, cust_code, rectyp, amount, total) VALUES (?, ?, ?, ?, ?, ?, ?)'));
  runChunks(lines, db.prepare('INSERT INTO chain_invoice_lines (chain, doc_num, seq_num, sku, sku_name, qty, unit_code, line_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'));
}

// เรียกจาก jobs/syncWorker.js ต่อท้าย Express/Bplus ใน worker เดียวกัน · ไม่ throw (ห้องหนึ่งพังไม่กระทบห้องอื่น)
async function runChainImport(db, root) {
  let n = 0;
  if (!root || !fs.existsSync(root)) return 0;
  for (const chain of CHAINS) {
    try { n += await syncChain(db, root, chain); } catch (e) { console.warn(`[chainRooms] ${chain.company} failed: ${e.message}`); }
  }
  return n;
}

module.exports = { runChainImport, syncChain, CHAINS, FROM_DATE };
