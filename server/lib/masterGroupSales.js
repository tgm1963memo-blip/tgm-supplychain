'use strict';

// ยอดขาย Express รายลูกค้า + การจัดกลุ่มตามมาสเตอร์ไฟล์ฝ่ายขาย (2026-12-16) — ใช้ร่วมกันในรายงาน LINE รายวันและ Excel สิ้นเดือน
// กติกาเทียบกับ Excel ฝ่ายขายแล้ว (11–15 ธ.ค. 2569 และ พ.ย. 2569 ต่าง 0.02%):
//   · ยอด = invoice_sales_daily (NETVAL ก่อน VAT หักใบลดหนี้) ของ TSS + TSS-NV (+ CONSI ฝากขายตามยอดสั่ง ถ้าขอ) ไม่รวม Bplus
//   · บวกบิลค่าขนส่ง/วัสดุ IT/IV — Excel ฝ่ายขายนับสองเล่มนี้ (หน้าอื่นในระบบไม่นับ ตามคำสั่งผู้ใช้ 2026-10-20, lib/salesDocs.js — ไม่เปลี่ยน)
//     (2026-12-17) ใช้ยอดบรรทัด invoice_lines (ก่อน VAT) แทน invoice_heads.total ซึ่งเป็น TOTAL รวม VAT · ใบที่ยังไม่มีบรรทัดใช้ total เดิม
//   · ไม่นับรายได้จากรหัสสินค้า EXCLUDED_SKUS (ST001/ST002, ผู้ใช้แจ้ง 2026-12-17 — ไฟล์ฝ่ายขาย พ.ย. 2569 ไม่มีรหัสนี้)
//     ARTRN ไม่มีมิติสินค้า → หักยอดบรรทัดจาก sales_lines_daily และบวกคืนใบลดหนี้ของรหัสนั้น (sales_return_lines)

const fs = require('fs');
const path = require('path');

const MASTER_PATH = path.join(__dirname, '..', 'db', 'data', 'weekly-report-master-groups.json');
const FEE_PREFIXES = ['IT', 'IV'];
const EXCLUDED_SKUS = ['ST001', 'ST002'];
const isExcludedSku = (sku) => EXCLUDED_SKUS.includes(String(sku || '').trim().toUpperCase());
const DEFAULT_TYPE = 'ร้านค้าทั่วไป', DEFAULT_GROUP = 'ร้านค้าทั่วไป';

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function loadMaster() {
  const j = JSON.parse(fs.readFileSync(MASTER_PATH, 'utf8'));
  return { groups: new Map(Object.entries(j.groups || {})), types: new Map(Object.entries(j.types || {})) };
}

// → classify(code) = { type, group, known } · known = false คือรหัสที่ยังไม่อยู่ในมาสเตอร์ไฟล์
//   ไม่อยู่ในมาสเตอร์: ออกบูธ (ตาม customer_profiles) → แถวออกบูธ · นอกนั้น → ร้านค้าทั่วไป (ตรงกับที่ฝ่ายขายลงไว้วันที่ 15 ธ.ค. 2569)
function classifier(db, master = loadMaster()) {
  const prof = db.prepare('SELECT category, corporate FROM customer_profiles WHERE code = ?');
  const cache = new Map();
  return (code) => {
    if (cache.has(code)) return cache.get(code);
    let r;
    if (master.groups.has(code)) {
      r = { type: clean(master.types.get(code)) || DEFAULT_TYPE, group: clean(master.groups.get(code)), known: true };
    } else {
      const p = prof.get(code) || {};
      r = { type: DEFAULT_TYPE, group: p.category === 'ออกบูธ' || p.corporate === 'ออกบูธ' ? 'ออกบูธ' : DEFAULT_GROUP, known: false };
    }
    cache.set(code, r);
    return r;
  };
}

// รหัสบริษัทใน invoice_sales_* ของปีนั้น (ปีเก่าเก็บเป็น TSS-68 / TSSN-68) — ช่วงข้ามปีเรียกแยกปี
function companiesOf(year, { consi = false } = {}) {
  const { yearSources } = require('../routes/dashboardExec');
  const src = yearSources(year);
  return Object.keys(src).filter((c) => src[c] === 'TSS' || src[c] === 'TSSNV' || (consi && src[c] === 'CONSI'));
}

// ยอดรายลูกค้าในช่วง from..to (ปีเดียวกัน) → Map<cust_code, บาท>
function salesByCustomer(db, { from, to, consi = false, feeDocs = true }) {
  if (from.slice(0, 4) !== to.slice(0, 4)) throw new Error('ช่วงวันที่ต้องอยู่ในปีเดียวกัน');
  const out = new Map();
  const add = (r) => out.set(r.cust_code, (out.get(r.cust_code) || 0) + (Number(r.a) || 0));
  const cos = JSON.stringify(companiesOf(Number(from.slice(0, 4)), { consi }));
  const skus = JSON.stringify(EXCLUDED_SKUS);
  db.prepare(`SELECT cust_code, SUM(amount) AS a FROM invoice_sales_daily
    WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ? GROUP BY cust_code`).all(cos, from, to).forEach(add);
  // รหัสสินค้าที่ไม่นับ: บิลขาย − บรรทัดขาย + บรรทัดลดหนี้ (ใบลดหนี้ถูกหักใน ARTRN ไปแล้ว)
  db.prepare(`SELECT cust_code, -SUM(amount) AS a FROM sales_lines_daily
    WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ? AND UPPER(TRIM(sku)) IN (SELECT value FROM json_each(?))
    GROUP BY cust_code`).all(cos, from, to, skus).forEach(add);
  db.prepare(`SELECT cust_code, SUM(ABS(amount)) AS a FROM sales_return_lines
    WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ? AND UPPER(TRIM(sku)) IN (SELECT value FROM json_each(?))
    GROUP BY cust_code`).all(cos, from, to, skus).forEach(add);
  if (feeDocs) feeDocRows(db, { from, to }).forEach((r) => add({ cust_code: r.cust_code, a: r.net }));
  return out;
}

// บิล IT/IV รายใบ: total = TOTAL หัวใบ (รวม VAT) · net = ยอดบรรทัดก่อน VAT ไม่รวม EXCLUDED_SKUS (ไม่มีบรรทัด = total)
// excluded = ยอดบรรทัด EXCLUDED_SKUS · ลดหนี้ (rectyp 5) ติดลบ
function feeDocRows(db, { from, to }) {
  const heads = db.prepare(`SELECT doc_num, doc_date, cust_code, company, rectyp, total FROM invoice_heads
    WHERE doc_date >= ? AND doc_date <= ? AND UPPER(SUBSTR(TRIM(doc_num), 1, 2)) IN (${FEE_PREFIXES.map((p) => `'${p}'`).join(', ')})
      AND (company IS NULL OR company NOT LIKE 'BP%')`).all(from, to);
  const lines = db.prepare('SELECT sku, line_value FROM invoice_lines WHERE doc_num = ?');
  return heads.map((h) => {
    const ls = lines.all(h.doc_num);
    const sign = h.rectyp === '5' ? -1 : 1;
    let kept = 0, excluded = 0;
    for (const l of ls) {
      const v = Math.abs(Number(l.line_value) || 0);
      if (isExcludedSku(l.sku)) excluded += v; else kept += v;
    }
    return { ...h, lines: ls.length, net: ls.length ? sign * kept : Number(h.total) || 0, excluded: sign * excluded };
  });
}

module.exports = { loadMaster, classifier, companiesOf, salesByCustomer, feeDocRows, clean, FEE_PREFIXES, EXCLUDED_SKUS, isExcludedSku, DEFAULT_TYPE, DEFAULT_GROUP };
