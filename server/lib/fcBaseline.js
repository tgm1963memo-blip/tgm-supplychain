'use strict';

// ข้อมูลตั้งต้นของ Sales Forecast (2026-12-10): หน่วยวางแผน, ประวัติขาย, ค่าแนะนำ, น้ำหนักวันส่งของ, สัดส่วนสาขา, ประเภทสินค้า
// ประวัติขาย = sales_lines_monthly.qty_base (หน่วยสต็อก = products.unit) · ไม่นับฝากขาย (CONSI) และขายระหว่างบริษัท (BP-TGM-IC)
const { groupNameOf } = require('./customerGroup');
const { addMonths } = require('./fcCalendar');

const EXCL_COMPANIES = ['CONSI', 'BP-TGM-IC'];
const EXCL_SQL = `company NOT IN (${EXCL_COMPANIES.map(c => `'${c}'`).join(',')})`;
const MT_CHANNELS = new Set(['mall', 'makro']);
const SPECIFIC_SHARE = 0.9; // SKU ที่หน่วยวางแผนเดียวซื้อ ≥90% ใน 6 เดือน = สินค้าเฉพาะ

const ymOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const lastFullMonth = (today = new Date()) => addMonths(ymOf(today), -1);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const r2 = x => Math.round(x * 100) / 100;

function getSetting(db, key, fallback) {
  const row = db.prepare('SELECT value FROM fc_settings WHERE key = ?').get(key);
  try { return row ? JSON.parse(row.value) : fallback; } catch { return fallback; }
}

// ── หน่วยวางแผน ──────────────────────────────────────────────────────────────────────────────
// เครือ (groupNameOf ของ customer_profiles.corporate) ที่มีตั้งแต่ 2 รหัส วางแผนระดับ corporate ('C:<เครือ>') เมื่อ
//   ① หมวดส่วนใหญ่ของเครือเป็นห้าง/Makro (ค่าเริ่มต้น) หรือ ② อยู่ใน fc_settings 'corp_level_corps' (เปิดเอง เช่น ร้านอาหารเครือ)
//   และไม่อยู่ใน 'branch_level_corps' (ปิดเอง) · ตรวจข้อมูลจริง 2026-12-10: ถ้าใช้แค่ "≥2 รหัส" จะได้ "พนักงาน" 380 รหัส
//   และ "Online" 299 รหัสเป็น corporate ด้วย จึงไม่เปิดให้เครือหมวดอื่นโดยอัตโนมัติ · ที่เหลือ = รายลูกค้า ('K:<รหัส>')
let unitCache = { at: 0, val: null };
function planUnits(db, { fresh = false } = {}) {
  if (!fresh && unitCache.val && Date.now() - unitCache.at < 5 * 60 * 1000) return unitCache.val;
  const rows = db.prepare(`
    SELECT c.code, COALESCE(NULLIF(p.name, ''), c.name) AS name, p.corporate, p.exec_channel
    FROM (SELECT code, name FROM customers UNION SELECT code, name FROM customer_profiles WHERE code NOT IN (SELECT code FROM customers)) c
    LEFT JOIN customer_profiles p ON p.code = c.code`).all();
  const branchLevel = new Set(getSetting(db, 'branch_level_corps', []));
  const corpLevelOn = new Set(getSetting(db, 'corp_level_corps', []));
  const byCorp = new Map();
  for (const r of rows) {
    if (!String(r.corporate || '').trim()) continue;
    const g = groupNameOf({ corporate: r.corporate, name: r.name, code: r.code });
    const e = byCorp.get(g) || byCorp.set(g, { n: 0, ch: {} }).get(g);
    e.n++;
    if (r.exec_channel) e.ch[r.exec_channel] = (e.ch[r.exec_channel] || 0) + 1;
  }
  const corpIsLevel = new Map();
  for (const [g, e] of byCorp) {
    const top = Object.entries(e.ch).sort((a, b) => b[1] - a[1])[0];
    corpIsLevel.set(g, e.n >= 2 && !branchLevel.has(g) && (corpLevelOn.has(g) || (top && MT_CHANNELS.has(top[0]))));
  }
  const custUnit = new Map(), units = new Map();
  for (const r of rows) {
    const g = String(r.corporate || '').trim() ? groupNameOf({ corporate: r.corporate, name: r.name, code: r.code }) : null;
    const corpLevel = !!(g && corpIsLevel.get(g));
    const key = corpLevel ? `C:${g}` : `K:${r.code}`;
    custUnit.set(r.code, key);
    let u = units.get(key);
    if (!u) {
      u = { plan_key: key, level: corpLevel ? 'corporate' : 'customer', name: corpLevel ? g : (r.name || r.code),
        corporate: g || null, cust_code: corpLevel ? null : r.code, cust_codes: [], channels: {} };
      units.set(key, u);
    }
    u.cust_codes.push(r.code);
    if (r.exec_channel) u.channels[r.exec_channel] = (u.channels[r.exec_channel] || 0) + 1;
  }
  for (const u of units.values()) {
    const top = Object.entries(u.channels).sort((a, b) => b[1] - a[1])[0];
    u.channel = top ? top[0] : null;
    u.is_mt = MT_CHANNELS.has(u.channel);
    delete u.channels;
  }
  // ลูกค้าที่มีแต่ในประวัติขาย (เช่น Bplus) = หน่วยรายลูกค้า
  const val = {
    custUnit, units,
    unitOf(code) {
      if (custUnit.has(code)) return units.get(custUnit.get(code));
      const key = `K:${code}`;
      if (!units.has(key)) units.set(key, { plan_key: key, level: 'customer', name: code, corporate: null, cust_code: code, cust_codes: [code], channel: null, is_mt: false });
      custUnit.set(code, key);
      return units.get(key);
    },
  };
  unitCache = { at: Date.now(), val };
  return val;
}
function clearUnitCache() { unitCache = { at: 0, val: null }; }

// ── ช่วงเดือนของ baseline ───────────────────────────────────────────────────────────────────
// lf = เดือนล่าสุดที่จบแล้ว (เดือนปัจจุบันยังขายไม่ครบ ไม่นับ) · avg3 = lf-2..lf · prior3 = lf-5..lf-3
// ly = เดือนเป้าหมายของปีก่อน · base_ly = avg3 ของปีก่อน (ใช้หาดัชนีฤดูกาล)
function windowFor(ym, today = new Date()) {
  let lf = lastFullMonth(today);
  if (lf >= ym) lf = addMonths(ym, -1); // forecast ย้อนหลัง/เดือนปัจจุบัน
  const base = [addMonths(lf, -2), addMonths(lf, -1), lf];
  const prior = [addMonths(lf, -5), addMonths(lf, -4), addMonths(lf, -3)];
  const baseLy = base.map(m => addMonths(m, -12));
  const ly = addMonths(ym, -12);
  const months = [...new Set([...prior, ...base, ...baseLy, ly])].sort();
  return { lf, base, prior, baseLy, ly, months, from: months[0], to: lf };
}

// ค่าแนะนำ = avg3 × ดัชนีฤดูกาล (ly / avg3 ปีก่อน, จำกัด 0.7–1.4) × (1 + ครึ่งหนึ่งของ trend จำกัด ±30%)
function baselineOf(series, w) {
  const q = m => Number(series[m] || 0);
  const avg = ms => ms.reduce((s, m) => s + q(m), 0) / ms.length;
  const avg3 = avg(w.base), prior = avg(w.prior), baseLy = avg(w.baseLy), ly = q(w.ly);
  const trend = prior > 0 ? clamp(avg3 / prior - 1, -0.3, 0.3) : 0;
  const si = baseLy > 0 && ly > 0 ? clamp(ly / baseLy, 0.7, 1.4) : 1;
  const suggest = avg3 > 0 ? avg3 * si * (1 + trend / 2) : (ly > 0 ? ly : 0);
  return { m1: r2(q(w.lf)), avg3: r2(avg3), ly: r2(ly), trend: r2(trend), si: r2(si), suggest: Math.round(suggest) };
}

// ประวัติราย cust × sku × เดือน (qty_base) · codes = null → ทุกลูกค้า
function history(db, { codes = null, skus = null, from, to }) {
  const where = [EXCL_SQL, 'ym >= ?', 'ym <= ?'];
  const params = [from, to];
  if (codes) { where.push('cust_code IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(codes)); }
  if (skus) { where.push('sku IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(skus)); }
  return db.prepare(`SELECT cust_code, sku, ym, SUM(qty_base) AS qty FROM sales_lines_monthly WHERE ${where.join(' AND ')}
    GROUP BY cust_code, sku, ym`).all(...params);
}

// ยอดรวมทั้งบริษัทราย sku × เดือน (มุมมอง planner)
function historyTotal(db, { skus = null, from, to }) {
  const where = [EXCL_SQL, 'ym >= ?', 'ym <= ?'];
  const params = [from, to];
  if (skus) { where.push('sku IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(skus)); }
  return db.prepare(`SELECT sku, ym, SUM(qty_base) AS qty FROM sales_lines_monthly WHERE ${where.join(' AND ')} GROUP BY sku, ym`).all(...params);
}

// น้ำหนักวันในสัปดาห์จากการส่งของ 90 วันล่าสุดของกลุ่มลูกค้า [อา..ส] · ไม่มีประวัติ = null (ใช้ค่าตั้งต้น)
function dowWeights(db, codes, today = new Date()) {
  const since = new Date(today.getTime() - 90 * 864e5).toISOString().slice(0, 10);
  // codes = null → ทั้งบริษัท (แถวยอดรวมของ planner)
  const rows = db.prepare(`SELECT CAST(strftime('%w', d) AS INTEGER) AS dow, SUM(qty_base) AS q FROM sales_lines_daily
    WHERE ${EXCL_SQL} AND d >= ? ${codes ? 'AND cust_code IN (SELECT value FROM json_each(?))' : ''} GROUP BY dow`)
    .all(...(codes ? [since, JSON.stringify(codes)] : [since]));
  const w = [0, 0, 0, 0, 0, 0, 0];
  for (const r of rows) if (r.q > 0) w[r.dow] = r.q;
  return w.some(x => x > 0) ? w : null;
}

// สัดส่วนสาขาของหน่วย corporate สำหรับ sku: ยอด 3 เดือนเต็มล่าสุดของ sku นั้น → ไม่มีใช้ทุก sku → ไม่มีเลยแบ่งเท่ากัน
function branchShares(db, unit, sku, today = new Date()) {
  const lf = lastFullMonth(today);
  const from = addMonths(lf, -2);
  const codes = JSON.stringify(unit.cust_codes);
  const q = (withSku) => db.prepare(`SELECT cust_code, SUM(qty_base) AS q FROM sales_lines_monthly
    WHERE ${EXCL_SQL} AND ym >= ? AND ym <= ? AND cust_code IN (SELECT value FROM json_each(?)) ${withSku ? 'AND sku = ?' : ''}
    GROUP BY cust_code HAVING SUM(qty_base) > 0`).all(...[from, lf, codes, ...(withSku ? [sku] : [])]);
  let rows = q(true);
  if (!rows.length) rows = q(false);
  if (!rows.length) return unit.cust_codes.map(c => ({ cust_code: c, share: 1 / unit.cust_codes.length }));
  const tot = rows.reduce((s, r) => s + r.q, 0);
  return rows.map(r => ({ cust_code: r.cust_code, share: r.q / tot }));
}

// จัดประเภทสินค้าอัตโนมัติจาก 6 เดือนเต็มล่าสุด · ไม่ทับแถวที่คนตั้งเอง (source='manual')
function autoClassify(db, { by = null, today = new Date() } = {}) {
  const lf = lastFullMonth(today);
  const pu = planUnits(db, { fresh: true });
  const rows = db.prepare(`SELECT cust_code, sku, SUM(qty_base) AS q FROM sales_lines_monthly
    WHERE ${EXCL_SQL} AND ym >= ? AND ym <= ? GROUP BY cust_code, sku HAVING SUM(qty_base) > 0`).all(addMonths(lf, -5), lf);
  const bySku = new Map();
  for (const r of rows) {
    const key = pu.unitOf(r.cust_code).plan_key;
    const m = bySku.get(r.sku) || bySku.set(r.sku, new Map()).get(r.sku);
    m.set(key, (m.get(key) || 0) + r.q);
  }
  const manual = new Set(db.prepare("SELECT sku FROM fc_sku_class WHERE source = 'manual'").all().map(r => r.sku));
  const up = db.prepare(`INSERT INTO fc_sku_class (sku, class, plan_key, top_share, source, set_by, updated_at) VALUES (?, ?, ?, ?, 'auto', ?, ?)
    ON CONFLICT(sku) DO UPDATE SET class = excluded.class, plan_key = excluded.plan_key, top_share = excluded.top_share,
      set_by = excluded.set_by, updated_at = excluded.updated_at WHERE fc_sku_class.source = 'auto'`);
  const now = new Date().toISOString();
  const count = { mt_specific: 0, cust_specific: 0, shared: 0, skipped_manual: 0 };
  db.exec('BEGIN');
  try {
    for (const [sku, m] of bySku) {
      if (manual.has(sku)) { count.skipped_manual++; continue; }
      const tot = [...m.values()].reduce((a, b) => a + b, 0);
      const [topKey, topQ] = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
      const share = topQ / tot;
      let cls = 'shared';
      if (share >= SPECIFIC_SHARE) cls = pu.units.get(topKey)?.is_mt ? 'mt_specific' : 'cust_specific';
      up.run(sku, cls, cls === 'shared' ? null : topKey, r2(share), by, now);
      count[cls]++;
    }
    db.exec('COMMIT');
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
  return count;
}

module.exports = { EXCL_COMPANIES, EXCL_SQL, MT_CHANNELS, planUnits, clearUnitCache, windowFor, baselineOf, history, historyTotal,
  dowWeights, branchShares, autoClassify, lastFullMonth, ymOf, getSetting };
