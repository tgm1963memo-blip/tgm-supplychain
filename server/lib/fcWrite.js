'use strict';

// ตัวช่วยเขียนแถว Sales Forecast ที่ใช้ร่วมกันระหว่าง routes/salesForecast.js และ lib/fcPromoSync.js
// (แบ่งยอดเดือนลงครึ่งสัปดาห์, กระจายสาขาของแถว corporate, ประวัติการแก้, หาหน่วยวางแผน)
const cal = require('./fcCalendar');
const fb = require('./fcBaseline');

const TOTAL_KEY = 'T:';
// วันที่ตามเวลาไทย — toISOString() เป็น UTC ทำให้ช่วง 00:00–06:59 ได้วันที่ของเมื่อวาน
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
const thisYm = () => today().slice(0, 7);

const writers = new WeakMap();

function fcWriter(db) {
  if (writers.has(db)) return writers.get(db);
  const period = ym => db.prepare('SELECT * FROM fc_periods WHERE ym = ?').get(ym) || { ym, status: 'open', submit_deadline: null };
  const holidaysOf = ym => new Set(db.prepare("SELECT d FROM fc_holidays WHERE d LIKE ? || '-%'").all(ym).map(r => r.d));
  const totalUnit = { plan_key: TOTAL_KEY, level: 'total', name: 'ยอดรวมทั้งบริษัท', corporate: null, cust_code: null, cust_codes: null };
  const unitFor = key => {
    if (key === TOTAL_KEY) return totalUnit;
    const pu = fb.planUnits(db);
    if (pu.units.has(key)) return pu.units.get(key);
    if (key.startsWith('K:')) { const u = pu.unitOf(key.slice(2)); return u && u.plan_key === key ? u : null; }
    return null;
  };
  const dowCache = new Map();
  const dowFor = unit => {
    const k = unit.plan_key;
    const hit = dowCache.get(k);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.w;
    const w = fb.dowWeights(db, unit.cust_codes);
    dowCache.set(k, { at: Date.now(), w });
    return w;
  };
  const allocRows = lineId => db.prepare('SELECT bucket AS key, date_from AS "from", date_to AS "to", qty, is_manual FROM fc_alloc WHERE line_id = ? ORDER BY date_from').all(lineId);

  // แบ่งยอดเดือนของแถวลงครึ่งสัปดาห์ · แถวโปร = เฉพาะครึ่งสัปดาห์ในช่วงโปร · manual = ช่องที่คงค่าไว้
  function writeAlloc(line, unit, manual = {}, strict = false) {
    const keys = line.kind === 'promo' && (line.promo_from || line.promo_to) ? cal.keysInRange(line.ym, line.promo_from, line.promo_to) : null;
    const opts = { dowWeights: dowFor(unit), holidays: holidaysOf(line.ym), onlyKeys: keys && keys.size ? keys : null };
    let r = cal.splitMonth(line.qty, line.ym, { ...opts, manual });
    // ยอดเดือนลดต่ำกว่าช่องที่แก้เอง (แก้จากตารางเดือน) → แบ่งใหม่ทั้งหมดในช่วงเดิม (โปร = เฉพาะช่วงโปร)
    if (r.error && !strict && Object.keys(manual).length) r = cal.splitMonth(line.qty, line.ym, opts);
    if (r.error) throw new Error(r.error);
    db.prepare('DELETE FROM fc_alloc WHERE line_id = ?').run(line.id);
    const ins = db.prepare('INSERT INTO fc_alloc (line_id, bucket, date_from, date_to, qty, is_manual) VALUES (?, ?, ?, ?, ?, ?)');
    for (const a of r.alloc) ins.run(line.id, a.key, a.from, a.to, a.qty, a.is_manual);
  }
  // กระจายแถว corporate ลงสาขา · codes = จำกัดเฉพาะสาขาเหล่านี้ (เช่น สาขาที่อยู่ในใบเคาะ) · คงสัดส่วนที่แก้เอง
  function writeBranches(line, unit, codes = null) {
    if (unit.level !== 'corporate') return;
    if (db.prepare('SELECT 1 FROM fc_branch_split WHERE line_id = ? AND is_manual = 1').get(line.id)) return;
    db.prepare('DELETE FROM fc_branch_split WHERE line_id = ?').run(line.id);
    const ins = db.prepare('INSERT INTO fc_branch_split (line_id, cust_code, share, is_manual) VALUES (?, ?, ?, 0)');
    const u = codes && codes.length ? { ...unit, cust_codes: codes } : unit;
    for (const s of fb.branchShares(db, u, line.sku)) ins.run(line.id, s.cust_code, s.share);
  }
  const logHist = (line, action, from, to, detail, uid) => db.prepare(`INSERT INTO fc_line_history (line_id, ym, plan_key, sku, action, from_qty, to_qty, detail, by_uid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(line.id, line.ym, line.plan_key, line.sku, action, from, to, detail ? JSON.stringify(detail) : null, uid);

  const w = { period, holidaysOf, unitFor, dowFor, allocRows, writeAlloc, writeBranches, logHist, totalUnit };
  writers.set(db, w);
  return w;
}

module.exports = { fcWriter, TOTAL_KEY, today, thisYm };
