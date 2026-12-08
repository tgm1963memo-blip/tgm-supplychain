'use strict';

// ยอดโรงงาน TGM ตามช่วงวันที่ (ย้ายจาก routes/dashboardExec.js expressTgmSwap, 2026-12-08 — ใช้ร่วมกับ /api/invoice_sales_daily_rows
// ของ Sales Overview ให้ยอดปีที่แล้วแบบตัดวันตรงกับ Dashboard: คุณแต้ว LY 1 ม.ค.–8 ธ.ค. 68 Dashboard 609.5 / Sales Overview 604.3 ล้าน)
//
// Makro/โลตัส TGM รายวัน (2026-10-08): Bplus ลงยอดลูกค้ากลุ่มนี้ (30-NW/30-NU …) เป็นบิลสรุปก้อนเดียววันสิ้นเดือน
// (เช่น 30 ก.ย. 2025 = 9.57 ล้าน) เลือกช่วงวันแล้วยอดหายทั้งก้อน — แฟ้ม TGM ของ Express มีบิลรายวันจริงของลูกค้าชุดเดียวกัน
// → ช่วงวันที่ใช้แถวรายวันของ Express TGM แทนแถว BP-TGM
// FIXED (2026-10-09, /code-review): แทนรายลูกค้า×เดือน เฉพาะเดือนที่ยอดทั้งเดือนของ Express TGM เท่ากับ Bplus (same)
// (2026-11-25) เดือนที่ยอดไม่ตรงกัน แต่บิลสรุปของ Bplus ทั้งหมดลงวันที่หลังช่วงที่เลือก (lump) — ในช่วงนี้ BP-TGM = 0 อยู่แล้ว
// จึงเติมแถวรายวันของ Express TGM ได้โดยไม่ซ้ำ (เช่น 30-NU-0005 โลตัส พ.ย. 2025)

// คีย์ `${cust}|${ym}` ที่ต้องแทน (same) / เติม (lump) ในช่วง from–to (YYYY-MM-DD)
function swapKeys(db, from, to) {
  const m0 = from.slice(0, 7), m1 = to.slice(0, 7);
  const same = new Set(db.prepare(`WITH bp AS (SELECT cust_code, substr(d, 1, 7) AS ym, SUM(amount) AS amt FROM invoice_sales_daily
      WHERE company = 'BP-TGM' AND substr(d, 1, 7) BETWEEN ? AND ? GROUP BY 1, 2),
    ex AS (SELECT cust_code, substr(d, 1, 7) AS ym, SUM(amount) AS amt FROM invoice_sales_daily
      WHERE company = 'TGM' AND substr(d, 1, 7) BETWEEN ? AND ? GROUP BY 1, 2)
    SELECT ex.cust_code, ex.ym FROM ex JOIN bp ON bp.cust_code = ex.cust_code AND bp.ym = ex.ym WHERE abs(bp.amt - ex.amt) < 1`)
    .all(m0, m1, m0, m1).map((r) => `${r.cust_code}|${r.ym}`));
  const lump = new Set(db.prepare(`SELECT cust_code, substr(d, 1, 7) AS ym FROM invoice_sales_daily
      WHERE company = 'BP-TGM' AND substr(d, 1, 7) BETWEEN ? AND ? GROUP BY 1, 2
      HAVING SUM(CASE WHEN d <= ? AND abs(amount) > 0.005 THEN 1 ELSE 0 END) = 0
         AND SUM(CASE WHEN d > ? AND abs(amount) > 0.005 THEN 1 ELSE 0 END) > 0`)
    .all(m0, m1, to, to).map((r) => `${r.cust_code}|${r.ym}`).filter((k) => !same.has(k)));
  return { same, lump };
}

// แถวปรับยอดรายลูกค้า (BP-TGM ติดลบ + TGM บวก) — filter = { sql: ' AND …', params } ต่อท้าย WHERE (สิทธิ์ / รหัส Sales)
// คืน [{ company, cust_code, ym, slm_code, amount, invoice_count }] · [] เมื่อไม่มีอะไรต้องปรับ
function swapRows(db, from, to, filter = { sql: '', params: [] }) {
  const { same, lump } = swapKeys(db, from, to);
  if (!same.size && !lump.size) return [];
  const inRange = (company, sign, keys) => db.prepare(`SELECT cust_code, substr(d, 1, 7) AS ym, slm_code, SUM(amount) AS amount, SUM(invoice_count) AS invoice_count
      FROM invoice_sales_daily WHERE company = ? AND d >= ? AND d <= ? ${filter.sql} GROUP BY 1, 2, 3`).all(company, from, to, ...filter.params)
    .filter((r) => keys.some((s) => s.has(`${r.cust_code}|${r.ym}`)))
    .map((r) => ({ company, cust_code: r.cust_code, ym: r.ym, slm_code: r.slm_code, amount: sign * (Number(r.amount) || 0), invoice_count: sign * (Number(r.invoice_count) || 0) }));
  return [...inRange('BP-TGM', -1, [same]), ...inRange('TGM', 1, [same, lump])];
}

module.exports = { swapKeys, swapRows };
