'use strict';

// สรุปยอดหน้า Dashboard (GET /api/dashboard_sales_summary) — แยกจาก app.js (2026-12-06) ให้รันใน worker thread ได้
// (jobs/readWorker.js) · query หนักหลายวินาทีตอนแคชหมด เดิมรันบน thread หลักทำให้ทั้ง server ค้าง (log [stall]) · ตรรกะเดิมไม่เปลี่ยน
const cs = require('./customerScope');
const ns = require('./nonSales');

function normalizeCompanyScope(value) {
  const s = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith('TGM')) return 'TGM';
  if (s.startsWith('CONSI')) return 'CONSI';
  if (s === 'TSSNV' || s.startsWith('TSSN') || s.includes('NV')) return 'TSSNV';
  if (s.startsWith('TSS')) return 'TSS';
  return s || 'TSS';
}

// query = { startYm, endYm, slmId } · user = req.user · คืน JSON ของ endpoint · พารามิเตอร์ผิด = throw (status 400)
function salesSummary(db, query, user) {
  query = query || {};
  const startYm = String(query.startYm || '').slice(0, 7);
  const endYm = String(query.endYm || '').slice(0, 7);
  const slmId = String(query.slmId || '').trim();
  if (!/^\d{4}-\d{2}$/.test(startYm) || !/^\d{4}-\d{2}$/.test(endYm)) {
    throw Object.assign(new Error('startYm and endYm are required in YYYY-MM format'), { status: 400 });
  }

  // Keep this endpoint cheap enough for the Dashboard's first screen. The previous implementation
  // selected every monthly customer/product row into Node and then reduced it in JavaScript. On the
  // live DB that meant hundreds of thousands of rows per page-open and could block the single SQLite
  // connection long enough for the browser to show "page unresponsive". Aggregate in SQLite instead;
  // only the final company totals and Top 10 lists cross the process boundary. Archive branch tables
  // are intentionally excluded here; this Dashboard endpoint is for the current operating year.
  const where = ['ym >= ?', 'ym <= ?'];
  const params = [startYm, endYm];
  // สิทธิ์ (2026-10-06): ผู้ที่ถูกจำกัด — เลือก Sales มา = ตัดให้เหลือเฉพาะรหัสที่ดูได้ · ไม่เลือก = รหัสที่ดูได้ + ลูกค้าเจ้า MT
  const scope = cs.resolveScope(db, user);
  let reqCodes = slmId ? [...new Set(slmId.split(',').map(s => s.trim()).filter(Boolean))] : [];
  if (!scope.all && reqCodes.length) reqCodes = reqCodes.filter(c => scope.slmCodes.includes(c));
  if (slmId || (!scope.all && reqCodes.length)) {
    // ผู้ใช้หนึ่งคนผูกได้หลายรหัส Express (sc_users.slm_codes) — client ส่งมาเป็น "101,110-1"
    where.push(reqCodes.length ? `slm_owner IN (${reqCodes.map(() => '?').join(',')})` : '0');
    params.push(...reqCodes);
  } else if (!scope.all) {
    const fs2 = cs.factSql(scope, { cust: 'cust_code', slm: 'slm_owner' });
    where.push(fs2.sql);
    params.push(...fs2.params);
  }
  // ไม่มีตัวกรอง Sales/สิทธิ์ = อ่านเกือบทั้งตาราง (ช่วง 2 ปี ≈ 70% ของ 4.3 แสนแถว) → สแกนตารางตรงๆ เร็วกว่าเดินผ่าน
  // idx_sales_ov_ym แล้วกระโดดอ่านแถวทีละแถว (วัดบน DB จริง 2026-12-03: 2.5 วิ → 0.6 วิ ต่อ query) · ถูกจำกัด = ใช้ index ตามเดิม
  const wholeTable = where.length === 2;
  { const ex = ns.excludeSql(db, 'cust_code'); where.push(ex.sql); params.push(...ex.params); }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const archiveListSql = `'TSS-67','TSS-68','TSSN-67','TSSN-68','CONSI-67'`;
  const canonicalCompanySql = `
    CASE
      WHEN UPPER(TRIM(company)) IN ('TSS-67','TSS-68') THEN 'TSS'
      WHEN UPPER(TRIM(company)) IN ('TSSN-67','TSSN-68') THEN 'TSSNV'
      WHEN UPPER(TRIM(company)) = 'CONSI-67' THEN 'CONSI'
      WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'TGM%' THEN 'TGM'
      WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'CONSI%' THEN 'CONSI'
      WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) IN ('TSSNV')
        OR UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'TSSN%'
        OR UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE '%NV%' THEN 'TSSNV'
      WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'TSS%' THEN 'TSS'
      ELSE COALESCE(NULLIF(UPPER(TRIM(company)),''),'TSS')
    END
  `;
  const baseCte = `
    WITH src AS (
      SELECT *, UPPER(TRIM(company)) AS raw_company, ${canonicalCompanySql} AS company_key
      FROM v_sales_overview_sales_monthly${wholeTable ? ' NOT INDEXED' : ''}
      ${whereSql}
    ), filtered AS (
      SELECT *
      FROM src
      WHERE raw_company NOT IN (${archiveListSql})
    )
  `;
  const companyRows = db.prepare(`
    ${baseCte}
    SELECT company_key AS company,
           SUM(COALESCE(qty,0)) AS qty,
           SUM(COALESCE(amount,0)) AS amount,
           SUM(COALESCE(invoice_count,0)) AS invoice_count,
           COUNT(*) AS count
    FROM filtered
    GROUP BY company_key
  `).all(...params);
  const topProducts = db.prepare(`
    ${baseCte}
    SELECT prod_code,
           COALESCE(MAX(NULLIF(prod_name,'')), prod_code) AS prod_name,
           SUM(COALESCE(qty,0)) AS qty,
           SUM(COALESCE(amount,0)) AS amount
    FROM filtered
    WHERE COALESCE(prod_code,'') <> ''
    GROUP BY prod_code
    HAVING amount <> 0 OR qty <> 0
  `).all(...params);
  // Top 10 สินค้า (2026-09-30, ผู้ใช้ขอ "คำนวณจากสินค้าย่อยทั้งหมด"): บรรทัดออเดอร์ของสินค้าชุด (มี item ย่อยใน
  // sales_line_components เช่น 90022-x / 90021-x) → หักยอดออกจากรหัสชุด แล้วกระจายให้สินค้าย่อยตามสัดส่วนจำนวนแพ็ค
  // (ราคาต่อหน่วยของสินค้าย่อยใน Express มีไม่ครบ จึงแบ่งตามจำนวน) · ช่วงเดือน/Sales/บริษัท ตามเงื่อนไขเดียวกับด้านบน
  const slmList = reqCodes;
  const setScope = !scope.all && !slmId ? cs.factSql(scope, { cust: 'o.cust_code', slm: 'o.slm_id' }) : null;
  let setRows = [];
  try {
    setRows = db.prepare(`
      WITH cl AS (SELECT order_id, seq_num, SUM(child_qty) AS tq FROM sales_line_components GROUP BY order_id, seq_num HAVING tq > 0),
      ln AS (
        SELECT l.order_id, l.seq_num, l.sku, l.line_value
        -- CROSS JOIN = บังคับลำดับ cl → l → o (planner เลือกเองแล้วช้ากว่า 3 เท่าบน DB จริง 2026-12-03 · ผลลัพธ์เท่าเดิม)
        FROM cl CROSS JOIN outbound_lines l ON l.order_id = cl.order_id AND l.seq_num = cl.seq_num
        CROSS JOIN outbound_orders o ON o.id = l.order_id
        WHERE substr(o.order_date, 1, 7) >= ? AND substr(o.order_date, 1, 7) <= ?
          AND UPPER(TRIM(o.company)) NOT IN (${archiveListSql})
          ${slmList.length ? `AND o.slm_id IN (${slmList.map(() => '?').join(',')})` : slmId && !scope.all ? 'AND 0' : ''}
          ${setScope ? `AND ${setScope.sql}` : ''}
          AND o.cust_code NOT IN (SELECT value FROM json_each(?))
      )
      SELECT 'p' AS k, ln.sku AS code, NULL AS name, SUM(ln.line_value) AS amt FROM ln GROUP BY ln.sku
      UNION ALL
      SELECT 'c', c.child_code, MAX(c.child_name), SUM(ln.line_value * c.child_qty / cl.tq)
      FROM ln JOIN sales_line_components c ON c.order_id = ln.order_id AND c.seq_num = ln.seq_num
      JOIN cl ON cl.order_id = ln.order_id AND cl.seq_num = ln.seq_num
      GROUP BY c.child_code
    `).all(startYm, endYm, ...slmList, ...(setScope ? setScope.params : []), ...ns.excludeSql(db).params);
  } catch (e) { console.warn('[dashboard] set explode:', e.message); }
  const prodMap = new Map(topProducts.map(r => [r.prod_code, { ...r, from_sets: 0 }]));
  for (const r of setRows) {
    const amt = Number(r.amt) || 0;
    if (r.k === 'p') { const cur = prodMap.get(r.code); if (cur) cur.amount -= amt; continue; }
    const cur = prodMap.get(r.code) || { prod_code: r.code, prod_name: null, qty: 0, amount: 0, from_sets: 0 };
    if (!cur.prod_name) cur.prod_name = db.prepare('SELECT name FROM products WHERE code = ?').get(r.code)?.name || r.name || r.code;
    cur.amount += amt; cur.from_sets += amt;
    prodMap.set(r.code, cur);
  }
  const topProductsOut = [...prodMap.values()].filter(r => r.amount > 0.5).sort((a, b) => b.amount - a.amount).slice(0, 10);
  const topCustomers = db.prepare(`
    ${baseCte}
    SELECT COALESCE(NULLIF(corporate,''), NULLIF(cust_name,''), NULLIF(cust_code,''), 'ไม่ระบุ') AS name,
           COUNT(DISTINCT NULLIF(cust_code,'')) AS branches,
           SUM(COALESCE(qty,0)) AS qty,
           SUM(COALESCE(amount,0)) AS amount
    FROM filtered
    GROUP BY name
    HAVING amount <> 0 OR qty <> 0
    ORDER BY amount DESC, qty DESC
    LIMIT 10
  `).all(...params);
  const companySales = {};
  for (const r of companyRows) {
    const company = normalizeCompanyScope(r.company);
    companySales[company] = {
      qty: Number(r.qty) || 0,
      amount: Number(r.amount) || 0,
      invoices: Number(r.invoice_count) || 0,
      count: Number(r.count) || 0,
    };
  }
  return ({
    startYm,
    endYm,
    deduped: true,
    companySales,
    totalAmount: companyRows.reduce((a, r) => a + (Number(r.amount) || 0), 0),
    totalQty: companyRows.reduce((a, r) => a + (Number(r.qty) || 0), 0),
    topProducts: topProductsOut.map((r) => ({
      code: r.prod_code,
      name: r.prod_name || r.prod_code,
      qty: Number(r.qty) || 0,
      amount: Number(r.amount) || 0,
      from_sets: Number(r.from_sets) || 0,
    })),
    topCustomers: topCustomers.map((r) => ({
      name: r.name || 'ไม่ระบุ',
      branches: Number(r.branches) || 0,
      qty: Number(r.qty) || 0,
      amount: Number(r.amount) || 0,
    })),
  });
}

module.exports = { salesSummary, normalizeCompanyScope };
