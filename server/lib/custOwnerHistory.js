'use strict';

// ประวัติ Sales เจ้าของลูกค้า (2026-12-11, ผู้ใช้สั่ง "จำเจ้าของตามฐานลูกค้า ณ วันที่ออกใบไว้เลย")
// ยอดขายยึดรหัส Sales ในใบกำกับ (ARTRN/STCRD SLMCOD) อยู่แล้ว — ข้อยกเว้นเดียวคือใบของแฟ้ม TSS ที่ไม่ได้ใส่ SLMCOD ซึ่งเดิมนับให้
// Sales ที่ฐานลูกค้า (customers.slm_id) ผูก "ตอนนี้" → เปลี่ยนเจ้าของใน Express แล้วยอดเก่าย้ายตามแบบ Express
// ตอนนี้: ทุกรอบ sync ลูกค้า (jobs/importFromExpress.js syncCustomers) บันทึกเจ้าของที่เปลี่ยนพร้อมวันที่ลงตารางนี้
// ใบไม่มีรหัส = เจ้าของ ณ วันที่ออกใบ (syncInvoiceSales / syncSalesLinesMonthly เติมตอนสร้างตาราง, v_invoice_heads ใช้ SQL เดียวกัน)
//   valid_from = '' = ตั้งแต่แรก (ครั้งแรกที่ระบบเห็นลูกค้านั้น — ก่อนหน้าไม่รู้ประวัติ ใช้เจ้าของตอนนั้น)
//   valid_from = 'YYYY-MM-DD' = วันที่ sync เห็นว่าเปลี่ยน (Express ไม่เก็บประวัติ จึงละเอียดได้แค่ระดับวันที่ sync)
//   slm_id = '' = ช่วงนั้นลูกค้าไม่ผูกใคร
// หน้าที่ใช้รหัส Sales ในใบจริง (ตาราง invoices ของ tgm-wms) ไม่แตะ

function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS customer_slm_history (
    cust_code  TEXT NOT NULL,
    slm_id     TEXT NOT NULL DEFAULT '',
    valid_from TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (cust_code, valid_from))`);
}

// บันทึกเจ้าของปัจจุบันของลูกค้าทุกรายที่ต่างจากแถวล่าสุด — เรียกหลัง upsert customers (ใน transaction เดียวกันได้)
function recordCustomerOwners(db, today = new Date().toLocaleDateString('sv-SE')) {
  ensureTable(db);
  const last = new Map(db.prepare(`SELECT h.cust_code, h.slm_id FROM customer_slm_history h
    WHERE h.valid_from = (SELECT MAX(x.valid_from) FROM customer_slm_history x WHERE x.cust_code = h.cust_code)`).all()
    .map(r => [r.cust_code, r.slm_id || '']));
  // เปลี่ยนหลายครั้งในวันเดียว = เก็บค่าสุดท้ายของวันนั้น
  const ins = db.prepare('INSERT OR REPLACE INTO customer_slm_history (cust_code, slm_id, valid_from) VALUES (?, ?, ?)');
  let changed = 0;
  for (const c of db.prepare('SELECT code, slm_id FROM customers').all()) {
    const code = String(c.code || '').trim();
    if (!code) continue;
    const cur = String(c.slm_id || '').trim();
    if (!last.has(code)) { ins.run(code, cur, ''); changed++; }
    else if (last.get(code) !== cur) { ins.run(code, cur, today); changed++; }
  }
  return changed;
}

// Map<CUST (upper)> -> [{from, slm}] เรียงตามวันที่
function loadOwnerHistory(db) {
  const out = new Map();
  try {
    for (const r of db.prepare('SELECT cust_code, slm_id, valid_from FROM customer_slm_history ORDER BY cust_code, valid_from').all()) {
      const k = String(r.cust_code).trim().toUpperCase();
      if (!out.has(k)) out.set(k, []);
      out.get(k).push({ from: r.valid_from || '', slm: String(r.slm_id || '').trim() });
    }
  } catch { /* ยังไม่มีตาราง */ }
  return out;
}

// เจ้าของลูกค้า ณ วันที่ (ISO) — '' = ไม่รู้ / ช่วงนั้นไม่ผูกใคร
function ownerAt(hist, custCode, isoDate) {
  const list = hist.get(String(custCode || '').trim().toUpperCase());
  if (!list) return '';
  let slm = '';
  for (const h of list) { if (h.from <= isoDate) slm = h.slm; else break; }
  return slm;
}

// ลายเซ็นของประวัติ — ใส่ในเงื่อนไขสร้างตารางสรุปใหม่ (sales_lines_*) เมื่อประวัติเปลี่ยน
function historySignature(db) {
  try { const r = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(valid_from), '') AS m FROM customer_slm_history").get(); return `${r.n}|${r.m}`; }
  catch { return '0|'; }
}

// นิพจน์ SQL: เจ้าของลูกค้า ณ วันที่ของแถว (NULL = ไม่รู้ / ไม่ผูกใคร)
const ownerAtSql = (cust, date) => `(SELECT NULLIF(TRIM(hh.slm_id), '') FROM customer_slm_history hh
  WHERE hh.cust_code = ${cust} AND hh.valid_from <= ${date} ORDER BY hh.valid_from DESC LIMIT 1)`;

module.exports = { ensureTable, recordCustomerOwners, loadOwnerHistory, ownerAt, historySignature, ownerAtSql };
