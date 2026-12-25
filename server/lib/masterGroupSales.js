'use strict';

// ยอดขาย Express รายลูกค้า + การจัดกลุ่มตามมาสเตอร์ไฟล์ฝ่ายขาย (2026-12-16) — ใช้ร่วมกันในรายงาน LINE รายวันและ Excel สิ้นเดือน
// กติกาเทียบกับ Excel ฝ่ายขายแล้ว (11–15 ธ.ค. 2569 และ พ.ย. 2569 ต่าง 0.02%):
//   · ยอด = invoice_sales_daily (NETVAL ก่อน VAT หักใบลดหนี้) ของ TSS + TSS-NV (+ CONSI ฝากขายตามยอดสั่ง ถ้าขอ) ไม่รวม Bplus
//   · บวกบิลค่าขนส่ง/วัสดุ IT/IV จาก invoice_heads.total — Excel ฝ่ายขายนับสองเล่มนี้
//     (หน้าอื่นในระบบไม่นับ ตามคำสั่งผู้ใช้ 2026-10-20, lib/salesDocs.js — ไม่เปลี่ยน)
//   · ไม่นับลูกค้า EXCLUDED_CUSTOMERS (2026-12-17): ST-001 จัดสินค้า / ST-002 จัดส่ง — ไม่ใช่รายได้ ฝ่ายขายตัดออกจากไฟล์
//     (รายงาน Express พ.ย. 2569 มี 183,757.51 / 62,007.89 · Sheet1 ฝ่ายขาย = รายงาน Express − สองรหัสนี้ พอดี)

const fs = require('fs');
const path = require('path');

const MASTER_PATH = path.join(__dirname, '..', 'db', 'data', 'weekly-report-master-groups.json');
const FEE_PREFIXES = ['IT', 'IV'];
const EXCLUDED_CUSTOMERS = ['ST-001', 'ST-002'];
const isExcludedCustomer = (code) => EXCLUDED_CUSTOMERS.includes(String(code || '').trim().toUpperCase());
const DEFAULT_TYPE = 'ร้านค้าทั่วไป', DEFAULT_GROUP = 'ร้านค้าทั่วไป';

// ลูกค้า Online เปิดรหัสใหม่เรื่อย ๆ — รหัสชุดนี้ในมาสเตอร์เป็นกลุ่ม Online ทุกราย (2026-12-23) รายใหม่จึงเข้า Online ไปก่อน ไม่ไปปนยอดร้านค้า
const ONLINE_CODE_RE = /^01-ON-/i;

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function loadMaster() {
  const j = JSON.parse(fs.readFileSync(MASTER_PATH, 'utf8'));
  return { groups: new Map(Object.entries(j.groups || {})), types: new Map(Object.entries(j.types || {})) };
}

// → classify(code) = { type, group, known } · known = false คือรหัสที่ยังไม่อยู่ในมาสเตอร์ไฟล์
//   ไม่อยู่ในมาสเตอร์: ออกบูธ (ตาม customer_profiles) → แถวออกบูธ · รหัส 01-ON-* → Online · นอกนั้น → ร้านค้าทั่วไป (ตรงกับที่ฝ่ายขายลงไว้วันที่ 15 ธ.ค. 2569)
// ค่าที่แก้จากหน้าเว็บ (ตาราง exec_customer_groups, routes/execGroups.js 2026-12-18) มาก่อนมาสเตอร์ไฟล์ · source บอกที่มา
function loadOverrides(db) {
  try {
    return new Map(db.prepare('SELECT cust_code, type, grp FROM exec_customer_groups').all().map((r) => [r.cust_code, r]));
  } catch { return new Map(); } // ฐานข้อมูลที่ยังไม่มีตาราง
}

function classifier(db, master = loadMaster(), overrides = loadOverrides(db)) {
  const prof = db.prepare('SELECT category, corporate FROM customer_profiles WHERE code = ?');
  const cache = new Map();
  return (code) => {
    if (cache.has(code)) return cache.get(code);
    let r;
    const o = overrides.get(code);
    if (o) {
      r = { type: clean(o.type) || DEFAULT_TYPE, group: clean(o.grp) || DEFAULT_GROUP, known: true, source: 'override' };
    } else if (master.groups.has(code)) {
      r = { type: clean(master.types.get(code)) || DEFAULT_TYPE, group: clean(master.groups.get(code)), known: true, source: 'master' };
    } else {
      const p = prof.get(code) || {};
      const booth = p.category === 'ออกบูธ' || p.corporate === 'ออกบูธ';
      r = { type: DEFAULT_TYPE, group: booth ? 'ออกบูธ' : ONLINE_CODE_RE.test(code || '') ? 'Online' : DEFAULT_GROUP, known: false, source: 'none' };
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
  const add = (r) => !isExcludedCustomer(r.cust_code) && out.set(r.cust_code, (out.get(r.cust_code) || 0) + (Number(r.a) || 0));
  db.prepare(`SELECT cust_code, SUM(amount) AS a FROM invoice_sales_daily
    WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ? GROUP BY cust_code`)
    .all(JSON.stringify(companiesOf(Number(from.slice(0, 4)), { consi })), from, to).forEach(add);
  if (feeDocs) {
    db.prepare(`SELECT cust_code, SUM(total) AS a FROM invoice_heads
      WHERE doc_date >= ? AND doc_date <= ? AND UPPER(SUBSTR(TRIM(doc_num), 1, 2)) IN (${FEE_PREFIXES.map((p) => `'${p}'`).join(', ')})
        AND (company IS NULL OR company NOT LIKE 'BP%') GROUP BY cust_code`).all(from, to).forEach(add);
  }
  return out;
}

module.exports = { loadMaster, loadOverrides, classifier, companiesOf, salesByCustomer, clean, FEE_PREFIXES, EXCLUDED_CUSTOMERS, isExcludedCustomer, DEFAULT_TYPE, DEFAULT_GROUP };
