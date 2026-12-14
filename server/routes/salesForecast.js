'use strict';

// Sales Forecast (2026-12-10, แผนที่ผู้ใช้อนุมัติ) — แทน /api/forecasts (CRUD กลางที่ sales เขียนไม่ได้ → ตกไป localStorage)
//   sales ห้าง: สินค้าเฉพาะห้าง + โปร · sales ร้านค้า: สินค้าเฉพาะลูกค้า · planner: สินค้าร่วม (ยอดสุดท้าย)
//   ยอดที่ sales กรอกให้สินค้าร่วม = ข้อมูลให้ planner ดูรายละเอียด (ไม่นับใน v_fc_final)
//   กรอกรายเดือน → ระบบแบ่งครึ่งสัปดาห์ (จ.–พ. / พฤ.–อา.) ตามวันที่ลูกค้ารับของจริง → แก้เองรายช่องได้
//   หน่วยวางแผน corporate กระจายลงสาขาตามสัดส่วนขาย 3 เดือน (แก้ได้)
const express = require('express');
const { requireRole } = require('../middleware/auth');
const cal = require('../lib/fcCalendar');
const fb = require('../lib/fcBaseline');
const { resolveScope, canSeeCust, SALES_ROLES } = require('../lib/customerScope');
const { codesOf } = require('../lib/salesTeams');
const { fcWriter, TOTAL_KEY, today } = require('../lib/fcWrite');
const promoSync = require('../lib/fcPromoSync');
const promoRoles = require('../lib/promoRoles');

const PLANNER_ROLES = ['superadmin', 'admin', 'planning', 'planning_manager', 'planning_officer', 'planning_worker'];
const PLANNER_MGR = ['superadmin', 'admin', 'planning', 'planning_manager'];
const SALES_MGR = ['superadmin', 'admin', 'manager', 'sales_manager'];
const SALES_WRITE = new Set([...SALES_ROLES, 'manager', 'superadmin', 'admin']);
const PROMO_LIVE = ['approved', 'keyed_to_express', 'pending_approval', 'pending_exec_approval'];
const DEVIATION = 0.3; // ต่างจากเฉลี่ย 3 เดือนเกิน ±30% ต้องระบุเหตุผลก่อนส่ง

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
const monthEnd = ym => cal.bucketsOfMonth(ym).slice(-1)[0].to;

module.exports = function salesForecastRoutes(db) {
  const router = express.Router();

  // ตัวช่วยเขียน (แบ่งครึ่งสัปดาห์ / สาขา / ประวัติ) ใช้ร่วมกับ lib/fcPromoSync.js
  const { period, holidaysOf, unitFor, allocRows, writeAlloc, writeBranches, logHist } = fcWriter(db);
  const isPlanner = u => PLANNER_ROLES.includes(u.role);
  const products = skus => {
    const m = new Map();
    if (!skus.length) return m;
    for (const p of db.prepare('SELECT code, name, unit FROM products WHERE code IN (SELECT value FROM json_each(?))').all(JSON.stringify(skus))) m.set(p.code, p);
    return m;
  };
  const classes = skus => {
    const m = new Map();
    if (!skus.length) return m;
    for (const c of db.prepare('SELECT sku, class, plan_key, source FROM fc_sku_class WHERE sku IN (SELECT value FROM json_each(?))').all(JSON.stringify(skus))) m.set(c.sku, c);
    return m;
  };
  const canSeeUnit = (scope, unit) => unit.plan_key === TOTAL_KEY || scope.all || unit.cust_codes.some(c => canSeeCust(scope, c));
  const ymOk = ym => cal.YM_RE.test(String(ym || ''));

  // สิทธิ์แก้แถว: แถวยอดรวม = planner · แถวหน่วยวางแผน = ฝ่ายขายที่เห็นลูกค้า (admin ได้ทั้งคู่)
  function writeCheck(user, scope, unit, existing, per) {
    if (unit.plan_key === TOTAL_KEY) { if (!isPlanner(user)) return 'แถวยอดรวมแก้ได้เฉพาะฝ่ายวางแผน'; }
    else if (!SALES_WRITE.has(user.role)) return 'ไม่มีสิทธิ์กรอก forecast ของลูกค้า';
    else if (!canSeeUnit(scope, unit)) return 'ไม่มีสิทธิ์ในลูกค้านี้';
    const mgr = SALES_MGR.includes(user.role) || PLANNER_MGR.includes(user.role);
    if (per.status === 'locked' && !['superadmin', 'admin'].includes(user.role)) return 'งวดนี้ล็อกแล้ว — แก้ได้เฉพาะครึ่งสัปดาห์ที่ยังไม่ถึง';
    if (existing?.status === 'approved' && !mgr) return 'แถวนี้อนุมัติแล้ว — ให้หัวหน้าเปิดแก้';
    return null;
  }

  // ── ข้อมูลอ้างอิง ──────────────────────────────────────────────────────────────────────────
  router.get('/calendar', (req, res) => {
    const ym = String(req.query.ym || '');
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    res.json({ ym, buckets: cal.bucketsOfMonth(ym).map(({ days, ...b }) => ({ ...b, days: days.length })), holidays: [...holidaysOf(ym)] });
  });

  router.get('/period', (req, res) => {
    const ym = String(req.query.ym || '');
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    res.json({ ...period(ym), me: { role: req.user.role, planner: isPlanner(req.user), sales: SALES_WRITE.has(req.user.role),
      sales_mgr: SALES_MGR.includes(req.user.role), planner_mgr: PLANNER_MGR.includes(req.user.role) } });
  });

  router.put('/period', requireRole(...PLANNER_MGR), (req, res) => {
    const { ym, status, submit_deadline } = req.body || {};
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    if (status && !['open', 'locked'].includes(status)) return bad(res, 'status ต้องเป็น open หรือ locked');
    const cur = period(ym), now = new Date().toISOString();
    const st = status || cur.status;
    db.prepare(`INSERT INTO fc_periods (ym, status, submit_deadline, locked_by, locked_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ym) DO UPDATE SET status = excluded.status, submit_deadline = excluded.submit_deadline, locked_by = excluded.locked_by,
        locked_at = excluded.locked_at, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(ym, st, submit_deadline === undefined ? cur.submit_deadline : (submit_deadline || null),
        st === 'locked' ? (cur.status === 'locked' ? cur.locked_by : req.user.uid) : null, st === 'locked' ? (cur.status === 'locked' ? cur.locked_at : now) : null, req.user.uid, now);
    res.json(period(ym));
  });

  // ── รายการหน่วยวางแผนที่ผู้ใช้เห็น + ความคืบหน้า ────────────────────────────────────────
  router.get('/units', (req, res) => {
    const ym = String(req.query.ym || '');
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    const scope = resolveScope(db, req.user);
    const pu = fb.planUnits(db);
    const lf = fb.lastFullMonth();
    const hist = db.prepare(`SELECT cust_code, COUNT(DISTINCT sku) AS skus, SUM(amount) AS amount FROM sales_lines_monthly
      WHERE ${fb.EXCL_SQL} AND ym >= ? AND ym <= ? GROUP BY cust_code`).all(cal.addMonths(lf, -5), lf);
    const agg = new Map();
    for (const h of hist) {
      if (!scope.all && !canSeeCust(scope, h.cust_code)) continue;
      const u = pu.unitOf(h.cust_code);
      const a = agg.get(u.plan_key) || agg.set(u.plan_key, { ...u, cust_count: u.cust_codes.length, amount_6m: 0, sku_count: 0, lines: 0, draft: 0, submitted: 0, approved: 0 }).get(u.plan_key);
      a.amount_6m += h.amount || 0;
      a.sku_count = Math.max(a.sku_count, h.skus);
    }
    for (const l of db.prepare("SELECT plan_key, status, COUNT(*) n FROM fc_lines WHERE ym = ? AND role_src = 'sales' GROUP BY plan_key, status").all(ym)) {
      let a = agg.get(l.plan_key);
      if (!a) {
        const u = unitFor(l.plan_key);
        if (!u || !canSeeUnit(scope, u)) continue;
        a = agg.set(l.plan_key, { ...u, cust_count: u.cust_codes.length, amount_6m: 0, sku_count: 0, lines: 0, draft: 0, submitted: 0, approved: 0 }).get(l.plan_key);
      }
      a.lines += l.n; a[l.status] += l.n;
    }
    const out = [...agg.values()].map(({ cust_codes, ...u }) => ({ ...u, amount_6m: Math.round(u.amount_6m) }))
      .sort((a, b) => b.amount_6m - a.amount_6m);
    res.json({ ym, period: period(ym), units: out });
  });

  // ── ตารางกรอกของหน่วยวางแผนเดียว ─────────────────────────────────────────────────────────
  router.get('/unit', (req, res) => {
    const ym = String(req.query.ym || ''), key = String(req.query.key || '');
    if (!ymOk(ym) || !key) return bad(res, 'ym และ key จำเป็น');
    const unit = unitFor(key);
    if (!unit || key === TOTAL_KEY) return bad(res, 'ไม่พบหน่วยวางแผน', 404);
    const scope = resolveScope(db, req.user);
    if (!canSeeUnit(scope, unit)) return bad(res, 'ไม่มีสิทธิ์ในลูกค้านี้', 403);
    const w = fb.windowFor(ym);
    const recentFrom = cal.addMonths(w.lf, -5);
    const hist = fb.history(db, { codes: unit.cust_codes, from: w.from < recentFrom ? w.from : recentFrom, to: w.lf });
    const series = new Map(), recent = new Set();
    for (const h of hist) {
      const s = series.get(h.sku) || series.set(h.sku, {}).get(h.sku);
      s[h.ym] = (s[h.ym] || 0) + h.qty;
      if (h.ym >= recentFrom && h.qty > 0) recent.add(h.sku);
    }
    const lines = db.prepare("SELECT * FROM fc_lines WHERE ym = ? AND plan_key = ? AND role_src = 'sales'").all(ym, key);
    const prev = db.prepare("SELECT sku, kind, promo_ref, qty FROM fc_lines WHERE ym = ? AND plan_key = ? AND role_src = 'sales'").all(cal.addMonths(ym, -1), key);
    const prevBase = new Map(prev.filter(p => p.kind === 'base').map(p => [p.sku, p.qty]));
    // rolling: ยอดรายเดือนของ 2 เดือนถัดไป (กรอกเฉพาะยอดเดือน ให้ planner วางวัตถุดิบล่วงหน้า)
    const aheadYms = req.query.ahead ? [1, 2].map(i => cal.addMonths(ym, i)) : [];
    const ahead = new Map();
    for (const l of aheadYms.length ? db.prepare(`SELECT id, ym, sku, qty, status, updated_at FROM fc_lines WHERE ym IN (SELECT value FROM json_each(?))
      AND plan_key = ? AND role_src = 'sales' AND kind = 'base'`).all(JSON.stringify(aheadYms), key) : []) {
      const m = ahead.get(l.sku) || ahead.set(l.sku, {}).get(l.sku);
      m[l.ym] = { id: l.id, qty: l.qty, status: l.status, updated_at: l.updated_at };
    }
    // แถวโปรจากใบเคาะที่ช่วงโปรทับเดือนนี้ (estimated_qty = ยอดคาดการณ์ต่อ SKU ทั้งเอกสาร → ใช้ค่าเฉลี่ยของแถวสาขา)
    const ms = `${ym}-01`, me = monthEnd(ym);
    const promos = db.prepare(`SELECT h.draft_no, h.doc_no, h.promo_name, h.status AS doc_status, h.fc_link, d.sku, AVG(d.estimated_qty) AS est,
        MIN(COALESCE(d.start_date, h.start_date)) AS s, MAX(COALESCE(d.due_date, h.due_date)) AS e
      FROM promo_drafts d JOIN promo_draft_headers h ON h.draft_no = d.draft_no
      WHERE h.status IN (SELECT value FROM json_each(?)) AND d.cust_code IN (SELECT value FROM json_each(?))
        AND COALESCE(d.start_date, h.start_date) <= ? AND COALESCE(d.due_date, h.due_date) >= ?
      GROUP BY h.draft_no, d.sku`).all(JSON.stringify(PROMO_LIVE), JSON.stringify(unit.cust_codes), me, ms);
    // โปรใน Express (ไม่มียอดคาดการณ์) — แสดงเป็นป้ายบนแถว
    const exPromo = new Set(db.prepare(`SELECT DISTINCT sku FROM promo_docs WHERE cust_code IN (SELECT value FROM json_each(?))
      AND start_date <= ? AND due_date >= ?`).all(JSON.stringify(unit.cust_codes), me, ms).map(r => r.sku));
    // ยอดขายจริงในเดือนนี้รายครึ่งสัปดาห์ (ระหว่างเดือน)
    const buckets = cal.bucketsOfMonth(ym);
    const actual = new Map();
    if (ms <= today()) {
      for (const r of db.prepare(`SELECT sku, d, SUM(qty_base) AS q FROM sales_lines_daily WHERE ${fb.EXCL_SQL} AND d >= ? AND d <= ?
        AND cust_code IN (SELECT value FROM json_each(?)) GROUP BY sku, d`).all(ms, me, JSON.stringify(unit.cust_codes))) {
        const b = buckets.find(x => x.from <= r.d && x.to >= r.d);
        const m = actual.get(r.sku) || actual.set(r.sku, {}).get(r.sku);
        m[b.key] = (m[b.key] || 0) + r.q;
      }
    }
    const skuSet = new Set([...recent, ...lines.map(l => l.sku), ...prevBase.keys(), ...promos.map(p => p.sku), ...ahead.keys()]);
    for (const s of String(req.query.add || '').split(',').map(x => x.trim()).filter(Boolean)) skuSet.add(s);
    const skus = [...skuSet];
    const prod = products(skus), cls = classes(skus);
    const lineBy = new Map(lines.map(l => [`${l.sku}|${l.kind}|${l.promo_ref}`, l]));
    const branchesOf = id => db.prepare('SELECT cust_code, share, is_manual FROM fc_branch_split WHERE line_id = ? ORDER BY share DESC').all(id);
    const pack = (sku, kind, promo_ref, extra = {}) => {
      const l = lineBy.get(`${sku}|${kind}|${promo_ref}`);
      return {
        sku, name: prod.get(sku)?.name || null, unit: prod.get(sku)?.unit || null, kind, promo_ref,
        class: cls.get(sku)?.class || 'shared', class_source: cls.get(sku)?.source || null,
        baseline: kind === 'base' ? fb.baselineOf(series.get(sku) || {}, w) : null,
        prev_qty: kind === 'base' ? (prevBase.get(sku) ?? null) : null,
        ahead: kind === 'base' && aheadYms.length ? (ahead.get(sku) || {}) : undefined,
        express_promo: exPromo.has(sku),
        actual: actual.get(sku) || null,
        line: l ? { ...l, alloc: allocRows(l.id), branches: unit.level === 'corporate' ? branchesOf(l.id) : null } : null,
        ...extra,
      };
    };
    const rows = skus.map(s => pack(s, 'base', ''));
    // ค่าแนะนำแถวโปร = ส่วนเพิ่ม (ยอดรวมช่วงโปรในใบเคาะ − ยอดปกติช่วงวันโปร) ของเดือน/หน่วยนี้ — ไม่ใช่ยอดรวม (กันนับซ้ำกับยอดปกติ)
    const plans = new Map();
    const incOf = p => {
      if (!plans.has(p.draft_no)) { try { plans.set(p.draft_no, promoSync.planDoc(db, p.draft_no, { force: true })); } catch { plans.set(p.draft_no, null); } }
      return plans.get(p.draft_no)?.targets.get(`${ym}|${key}|${p.sku}`) || null;
    };
    for (const p of promos) {
      const tg = incOf(p);
      rows.push(pack(p.sku, 'promo', p.draft_no, { promo: { doc_no: p.doc_no, name: p.promo_name, from: p.s, to: p.e, est: tg ? tg.inc : null,
        total: tg?.total ?? null, normal: tg?.normal ?? null, doc_total: p.est, linked: !!p.fc_link && promoSync.LIVE.includes(p.doc_status), doc_status: p.doc_status } }));
    }
    for (const l of lines) if (l.kind === 'promo' && !promos.some(p => p.draft_no === l.promo_ref && p.sku === l.sku)) rows.push(pack(l.sku, 'promo', l.promo_ref)); // ใบโปรถูกยกเลิก/เลื่อน แต่ยังมียอดค้าง
    rows.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'base' ? -1 : 1) || (b.baseline?.avg3 || 0) - (a.baseline?.avg3 || 0) || a.sku.localeCompare(b.sku));
    const { cust_codes, ...u } = unit;
    const names = unit.level === 'corporate' ? db.prepare(`SELECT code, COALESCE(NULLIF(p.branch,''), p.name) AS name FROM customer_profiles p WHERE code IN (SELECT value FROM json_each(?))`).all(JSON.stringify(cust_codes)) : [];
    res.json({ ym, unit: { ...u, cust_count: cust_codes.length, branch_names: Object.fromEntries(names.map(n => [n.code, n.name])) },
      period: period(ym), window: w, buckets: buckets.map(({ days, ...b }) => b), ahead_yms: aheadYms,
      ahead_periods: Object.fromEntries(aheadYms.map(a => [a, period(a).status])), rows });
  });

  // ── มุมมอง planner: สินค้าร่วม ────────────────────────────────────────────────────────────
  router.get('/shared', requireRole(...PLANNER_ROLES), (req, res) => {
    const ym = String(req.query.ym || '');
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    const w = fb.windowFor(ym);
    const recentFrom = cal.addMonths(w.lf, -5);
    const series = new Map(), recent = new Set();
    for (const h of fb.historyTotal(db, { from: w.from < recentFrom ? w.from : recentFrom, to: w.lf })) {
      const s = series.get(h.sku) || series.set(h.sku, {}).get(h.sku);
      s[h.ym] = h.qty;
      if (h.ym >= recentFrom && h.qty > 0) recent.add(h.sku);
    }
    const allCls = new Map(db.prepare('SELECT sku, class FROM fc_sku_class').all().map(c => [c.sku, c.class]));
    const isShared = s => (allCls.get(s) || 'shared') === 'shared';
    const salesRef = new Map();
    // base_avg3 = ผลรวมเฉลี่ย 3 เดือนของลูกค้าที่ sales กรอกแล้ว → ส่วนที่ไม่มีใครกรอก ≈ avg3 ทั้งบริษัท − base_avg3
    for (const r of db.prepare(`SELECT sku, COUNT(*) n, SUM(qty) q, SUM(COALESCE(base_avg3, 0)) b, MAX(updated_at) at FROM fc_lines
      WHERE ym = ? AND role_src = 'sales' AND kind = 'base' GROUP BY sku`).all(ym)) salesRef.set(r.sku, r);
    const promoRef = new Map(db.prepare(`SELECT sku, SUM(qty) q FROM fc_lines WHERE ym = ? AND kind = 'promo' GROUP BY sku`).all(ym).map(r => [r.sku, r.q]));
    const plan = new Map(db.prepare("SELECT * FROM fc_lines WHERE ym = ? AND plan_key = ? AND role_src = 'planner'").all(ym, TOTAL_KEY).map(l => [l.sku, l]));
    const skus = [...new Set([...recent, ...salesRef.keys(), ...plan.keys()])].filter(isShared);
    const prod = products(skus);
    const rows = skus.map(sku => {
      const l = plan.get(sku), sr = salesRef.get(sku);
      return {
        sku, name: prod.get(sku)?.name || null, unit: prod.get(sku)?.unit || null, class: allCls.get(sku) || null,
        baseline: fb.baselineOf(series.get(sku) || {}, w),
        sales_ref: sr ? { lines: sr.n, qty: sr.q, base_avg3: Math.round(sr.b * 100) / 100, updated_at: sr.at } : null,
        promo_qty: promoRef.get(sku) || 0,
        sales_changed_after_plan: !!(l && sr && sr.at > l.updated_at),
        line: l ? { ...l, alloc: allocRows(l.id) } : null,
      };
    }).sort((a, b) => b.baseline.avg3 - a.baseline.avg3 || a.sku.localeCompare(b.sku));
    res.json({ ym, period: period(ym), window: w, buckets: cal.bucketsOfMonth(ym).map(({ days, ...b }) => b), rows });
  });

  // รายละเอียดยอดที่ sales กรอกของ SKU (ราย หน่วยวางแผน × ครึ่งสัปดาห์)
  router.get('/shared/detail', requireRole(...PLANNER_ROLES), (req, res) => {
    const ym = String(req.query.ym || ''), sku = String(req.query.sku || '');
    if (!ymOk(ym) || !sku) return bad(res, 'ym และ sku จำเป็น');
    const lines = db.prepare(`SELECT l.*, u.name AS by_name, c.name AS created_name, h.doc_no AS promo_doc_no, h.promo_name
      FROM fc_lines l LEFT JOIN sc_users u ON u.uid = l.updated_by LEFT JOIN sc_users c ON c.uid = l.created_by
      LEFT JOIN promo_draft_headers h ON l.kind = 'promo' AND h.draft_no = l.promo_ref
      WHERE l.ym = ? AND l.sku = ? AND l.role_src = 'sales' ORDER BY l.kind, l.qty DESC`).all(ym, sku);
    res.json({ ym, sku, rows: lines.map(l => ({ ...l, unit_name: unitFor(l.plan_key)?.name || l.plan_key, alloc: allocRows(l.id) })) });
  });

  // ── บันทึกยอดรายเดือน (bulk) ───────────────────────────────────────────────────────────
  // PUT { ym, rows: [{ plan_key, sku, kind?, promo_ref?, promo_from?, promo_to?, qty, reason?, note?, base_avg3?, base_suggest? }] }
  // qty ว่าง = ลบแถว · คืนผลรายแถว (แถวที่ผิดไม่ทำให้แถวอื่นล้ม)
  router.put('/lines', (req, res) => {
    const { ym } = req.body || {};
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!ymOk(ym) || !rows) return bad(res, 'ym และ rows จำเป็น');
    if (rows.length > 3000) return bad(res, 'too many rows');
    const scope = resolveScope(db, req.user), per = period(ym), now = new Date().toISOString();
    const skuExists = db.prepare(`SELECT 1 FROM products WHERE code = ? UNION ALL SELECT 1 FROM sales_lines_monthly WHERE sku = ? LIMIT 1`);
    const getLine = db.prepare('SELECT * FROM fc_lines WHERE ym = ? AND plan_key = ? AND sku = ? AND kind = ? AND promo_ref = ? AND role_src = ?');
    const promoDoc = db.prepare('SELECT 1 FROM promo_draft_headers WHERE draft_no = ?');
    const myCode = codesOf(req.user)[0] || null;
    const results = [];
    for (const [i, r] of rows.entries()) {
      const key = String(r?.plan_key || ''), sku = String(r?.sku || '').trim();
      const kind = r?.kind === 'promo' ? 'promo' : 'base', promoRef = kind === 'promo' ? String(r?.promo_ref || '') : '';
      const out = { i, plan_key: key, sku, kind, promo_ref: promoRef };
      try {
        const unit = unitFor(key);
        if (!unit) throw new Error('ไม่พบหน่วยวางแผน');
        if (!sku || !skuExists.get(sku, sku)) throw new Error(`ไม่พบรหัสสินค้า ${sku || '(ว่าง)'}`);
        if (kind === 'promo' && (!promoRef || key === TOTAL_KEY)) throw new Error('แถวโปรต้องมีเลขใบเคาะ');
        for (const d of ['promo_from', 'promo_to']) if (r[d] != null && r[d] !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(r[d]))) throw new Error('วันที่โปรไม่ถูกต้อง');
        const roleSrc = key === TOTAL_KEY ? 'planner' : 'sales';
        const ex = getLine.get(ym, key, sku, kind, promoRef, roleSrc);
        const err = writeCheck(req.user, scope, unit, ex, per);
        if (err) throw new Error(err);
        if (kind === 'promo' && !ex && !promoDoc.get(promoRef)) throw new Error(`ไม่พบใบเคาะ ${promoRef}`);
        // หน่วย MT มีเซลส์หลายคนเห็นร่วมกัน: หน้าเว็บส่ง updated_at ที่เห็นล่าสุดมา ถ้าไม่ตรง = มีคนแก้ไปก่อน → ไม่เขียนทับ
        if (r && Object.prototype.hasOwnProperty.call(r, 'expect_updated_at') && (ex?.updated_at ?? null) !== (r.expect_updated_at ?? null)) {
          out.conflict = true;
          throw new Error(`มีคนแก้แถวนี้ไปแล้ว (ยอดล่าสุด ${ex ? ex.qty : 'ว่าง'}) — โหลดหน้าใหม่ก่อนแก้`);
        }
        const qty = num(r.qty);
        db.exec('BEGIN');
        try {
          if (qty === null && ex?.source === 'promo_doc') throw new Error('แถวนี้มาจากใบเคาะ — ใส่ 0 แทน หรือเอาติ๊ก "นำยอดเข้า Forecast" ออกในใบเคาะ');
          if (qty === null) {
            if (ex) { db.prepare('DELETE FROM fc_lines WHERE id = ?').run(ex.id); logHist(ex, 'delete', ex.qty, null, null, req.user.uid); }
            out.deleted = !!ex;
          } else {
            if (!Number.isFinite(qty) || qty < 0) throw new Error('ยอดต้องเป็นตัวเลขไม่ติดลบ');
            const fields = { qty, reason: r.reason ?? ex?.reason ?? null, note: r.note ?? ex?.note ?? null,
              promo_from: r.promo_from ?? ex?.promo_from ?? null, promo_to: r.promo_to ?? ex?.promo_to ?? null,
              base_avg3: num(r.base_avg3) ?? ex?.base_avg3 ?? null, base_suggest: num(r.base_suggest) ?? ex?.base_suggest ?? null };
            let line;
            if (ex) {
              db.prepare(`UPDATE fc_lines SET qty = ?, reason = ?, note = ?, promo_from = ?, promo_to = ?, base_avg3 = ?, base_suggest = ?,
                status = CASE WHEN status = 'approved' THEN 'approved' ELSE 'draft' END, updated_by = ?, updated_at = ? WHERE id = ?`)
                .run(fields.qty, fields.reason, fields.note, fields.promo_from, fields.promo_to, fields.base_avg3, fields.base_suggest, req.user.uid, now, ex.id);
              line = { ...ex, ...fields };
              if (ex.qty !== qty) logHist(line, 'qty', ex.qty, qty, null, req.user.uid);
              // แถวจากใบเคาะ: เซลส์แก้ยอดเอง → sync ครั้งถัดไปไม่ทับ (แจ้งยอดใบเคาะล่าสุดให้กดรับแทน)
              if (ex.source === 'promo_doc' && ex.qty !== qty) db.prepare('UPDATE fc_lines SET manual_override = 1 WHERE id = ?').run(ex.id);
            } else {
              const prodUnit = db.prepare('SELECT unit FROM products WHERE code = ?').get(sku)?.unit || null;
              const id = db.prepare(`INSERT INTO fc_lines (ym, plan_key, level, corporate, cust_code, sku, unit, qty, kind, promo_ref, promo_from, promo_to,
                  role_src, slm_code, reason, note, base_avg3, base_suggest, created_by, updated_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(ym, key, unit.level, unit.corporate, unit.cust_code, sku, prodUnit, qty, kind, promoRef, fields.promo_from, fields.promo_to,
                  roleSrc, roleSrc === 'sales' ? myCode : null, fields.reason, fields.note, fields.base_avg3, fields.base_suggest, req.user.uid, req.user.uid, now, now).lastInsertRowid;
              line = getLine.get(ym, key, sku, kind, promoRef, roleSrc);
              line.id = Number(id);
              logHist(line, 'create', null, qty, null, req.user.uid);
            }
            const manual = Object.fromEntries(db.prepare('SELECT bucket, qty FROM fc_alloc WHERE line_id = ? AND is_manual = 1').all(line.id).map(a => [a.bucket, a.qty]));
            writeAlloc(line, unit, manual);
            writeBranches(line, unit);
            if (per.status === 'locked') db.prepare('UPDATE fc_lines SET changed_after_lock = 1 WHERE id = ?').run(line.id);
            out.id = line.id;
            out.updated_at = now;
          }
          db.exec('COMMIT');
          out.ok = true;
        } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
      } catch (e) { out.ok = false; out.error = e.message; }
      results.push(out);
    }
    const failed = results.filter(r => !r.ok).length;
    // ตอบ 200 เสมอ: หน้าเว็บอ่านผลรายแถว (เหตุผลที่ล้ม เช่น ล็อกงวด / อนุมัติแล้ว / มีคนแก้ก่อน) แทนข้อความ Bad Request
    res.json({ saved: results.length - failed, failed, results });
  });

  // ── แก้ครึ่งสัปดาห์เอง ───────────────────────────────────────────────────────────────────
  // PUT { manual: { "2026-12-W2a": 120, ... } } ช่องที่ไม่ส่ง = ให้ระบบแบ่ง · { reset: true } = แบ่งใหม่ทั้งหมด
  // งวดล็อกแล้ว: แก้ได้เฉพาะช่องที่ยังไม่ถึง และยอดเดือน = ผลรวมช่องหลังแก้ (ทำเครื่องหมาย "เปลี่ยนหลังล็อก")
  router.put('/lines/:id/alloc', (req, res) => {
    const line = db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(Number(req.params.id));
    if (!line) return bad(res, 'ไม่พบแถว', 404);
    const unit = unitFor(line.plan_key);
    if (!unit) return bad(res, 'หน่วยวางแผนของแถวนี้ถูกเปลี่ยนระดับแล้ว', 409);
    const scope = resolveScope(db, req.user), per = period(line.ym);
    const locked = per.status === 'locked';
    const err = writeCheck(req.user, scope, unit, line, { ...per, status: 'open' });
    if (err) return bad(res, err, 403);
    const cur = allocRows(line.id);
    const keys = new Set(cur.map(a => a.key));
    const manualIn = req.body?.reset ? {} : { ...(req.body?.manual && typeof req.body.manual === 'object' ? req.body.manual : {}) };
    for (const [k, v] of Object.entries(manualIn)) {
      if (!keys.has(k)) return bad(res, `ช่อง ${k} ไม่อยู่ในเดือนนี้`);
      if (!Number.isFinite(Number(v)) || Number(v) < 0) return bad(res, `ยอดช่อง ${k} ไม่ถูกต้อง`);
    }
    try {
      db.exec('BEGIN');
      if (locked && !['superadmin', 'admin'].includes(req.user.role)) {
        const t = today();
        const past = cur.filter(a => a.from <= t);
        for (const k of Object.keys(manualIn)) {
          const p = past.find(a => a.key === k);
          if (!p) continue;
          if (Math.abs(Number(manualIn[k]) - p.qty) > 1e-9) throw new Error(`ช่อง ${k} ผ่านไปแล้ว แก้ไม่ได้หลังล็อกงวด`);
          delete manualIn[k];
        }
        // ช่องที่ผ่านแล้วตรึงไว้ ช่องที่ส่งมาใช้ค่าใหม่ ที่เหลือคงค่าเดิม → ยอดเดือนใหม่ = ผลรวม
        const next = Object.fromEntries(cur.map(a => [a.key, a.key in manualIn ? Number(manualIn[a.key]) : a.qty]));
        const qty = Math.round(Object.values(next).reduce((s, v) => s + v, 0) * 100) / 100;
        db.prepare('UPDATE fc_lines SET qty = ?, changed_after_lock = 1, updated_by = ?, updated_at = ? WHERE id = ?').run(qty, req.user.uid, new Date().toISOString(), line.id);
        const upd = db.prepare('UPDATE fc_alloc SET qty = ?, is_manual = CASE WHEN ? THEN 1 ELSE is_manual END WHERE line_id = ? AND bucket = ?');
        for (const [k, v] of Object.entries(next)) upd.run(v, k in manualIn ? 1 : 0, line.id, k);
        logHist(line, 'alloc_after_lock', line.qty, qty, manualIn, req.user.uid);
      } else {
        writeAlloc(line, unit, Object.fromEntries(Object.entries(manualIn).map(([k, v]) => [k, Number(v)])), true);
        const sum = allocRows(line.id).reduce((s, a) => s + a.qty, 0);
        if (Math.abs(sum - line.qty) > 0.01) throw new Error(`ผลรวมรายครึ่งสัปดาห์ (${sum}) ไม่เท่ายอดเดือน (${line.qty})`);
        db.prepare("UPDATE fc_lines SET updated_by = ?, updated_at = ?, status = CASE WHEN status = 'approved' THEN 'approved' ELSE 'draft' END WHERE id = ?").run(req.user.uid, new Date().toISOString(), line.id);
        logHist(line, req.body?.reset ? 'alloc_reset' : 'alloc', line.qty, line.qty, manualIn, req.user.uid);
      }
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); return bad(res, e.message); }
    res.json({ line: db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(line.id), alloc: allocRows(line.id) });
  });

  // ── สัดส่วนสาขาของแถว corporate ───────────────────────────────────────────────────────────
  // PUT { shares: { "<cust_code>": 40, ... } } (ค่าสัมพัทธ์ ระบบปรับให้รวม 100%) · { reset: true } = กลับไปใช้สัดส่วนจากยอดขาย
  router.put('/lines/:id/branches', (req, res) => {
    const line = db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(Number(req.params.id));
    if (!line) return bad(res, 'ไม่พบแถว', 404);
    const unit = unitFor(line.plan_key);
    if (!unit || unit.level !== 'corporate') return bad(res, 'แถวนี้ไม่ใช่ระดับ corporate');
    const err = writeCheck(req.user, resolveScope(db, req.user), unit, line, period(line.ym));
    if (err) return bad(res, err, 403);
    const allowed = new Set(unit.cust_codes);
    try {
      db.exec('BEGIN');
      db.prepare('DELETE FROM fc_branch_split WHERE line_id = ?').run(line.id);
      if (req.body?.reset) writeBranches(line, unit);
      else {
        const ent = Object.entries(req.body?.shares || {}).map(([c, v]) => [c, Number(v)]).filter(([, v]) => v > 0);
        for (const [c, v] of ent) { if (!allowed.has(c)) throw new Error(`สาขา ${c} ไม่อยู่ใน ${unit.name}`); if (!Number.isFinite(v)) throw new Error(`สัดส่วน ${c} ไม่ถูกต้อง`); }
        const tot = ent.reduce((s, [, v]) => s + v, 0);
        if (!tot) throw new Error('ต้องมีอย่างน้อย 1 สาขา');
        const ins = db.prepare('INSERT INTO fc_branch_split (line_id, cust_code, share, is_manual) VALUES (?, ?, ?, 1)');
        for (const [c, v] of ent) ins.run(line.id, c, v / tot);
      }
      logHist(line, 'branches', line.qty, line.qty, req.body, req.user.uid);
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); return bad(res, e.message); }
    res.json({ branches: db.prepare('SELECT cust_code, share, is_manual FROM fc_branch_split WHERE line_id = ? ORDER BY share DESC').all(line.id) });
  });

  // ── ส่ง / อนุมัติ / เปิดแก้ ───────────────────────────────────────────────────────────────
  // POST /submit { ym, plan_key? } — แถวร่างของหน่วยวางแผนที่ผู้ใช้เห็น · แถวที่ต่างจากเฉลี่ยเกิน ±30% ต้องมีเหตุผล
  router.post('/submit', (req, res) => {
    const { ym, plan_key } = req.body || {};
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    const scope = resolveScope(db, req.user);
    const planner = isPlanner(req.user);
    const cand = db.prepare("SELECT * FROM fc_lines WHERE ym = ? AND status = 'draft'" + (plan_key ? ' AND plan_key = ?' : '')).all(...(plan_key ? [ym, plan_key] : [ym]))
      .filter(l => l.plan_key === TOTAL_KEY ? planner : (SALES_WRITE.has(req.user.role) && canSeeUnit(scope, unitFor(l.plan_key) || { cust_codes: [] })));
    const missing = cand.filter(l => l.kind === 'base' && l.base_avg3 > 0 && Math.abs(l.qty - l.base_avg3) / l.base_avg3 > DEVIATION && !String(l.reason || '').trim());
    if (missing.length) return res.status(422).json({ error: `มี ${missing.length} แถวที่ต่างจากเฉลี่ย 3 เดือนเกิน ±30% — กรุณาระบุเหตุผล`, missing: missing.map(l => ({ id: l.id, plan_key: l.plan_key, sku: l.sku, qty: l.qty, base_avg3: l.base_avg3 })) });
    const upd = db.prepare("UPDATE fc_lines SET status = 'submitted', updated_at = ? WHERE id = ?");
    const now = new Date().toISOString();
    try {
      db.exec('BEGIN');
      for (const l of cand) { upd.run(now, l.id); logHist(l, 'submit', l.qty, l.qty, null, req.user.uid); }
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); return bad(res, e.message, 500); }
    res.json({ submitted: cand.length });
  });

  // POST /approve { ids: [...] } หรือ { ym, plan_key } · POST /reopen { ids }
  function decide(req, res, to) {
    const { ids, ym, plan_key } = req.body || {};
    const scope = resolveScope(db, req.user);
    let lines;
    if (Array.isArray(ids) && ids.length) lines = db.prepare('SELECT * FROM fc_lines WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids.map(Number)));
    else if (ymOk(ym) && plan_key) lines = db.prepare('SELECT * FROM fc_lines WHERE ym = ? AND plan_key = ?').all(ym, plan_key);
    else return bad(res, 'ids หรือ ym + plan_key จำเป็น');
    const from = to === 'approved' ? 'submitted' : 'approved';
    const ok = [], denied = [];
    for (const l of lines.filter(x => x.status === from || (to === 'draft' && x.status === 'submitted'))) {
      const can = l.plan_key === TOTAL_KEY ? PLANNER_MGR.includes(req.user.role)
        : SALES_MGR.includes(req.user.role) && canSeeUnit(scope, unitFor(l.plan_key) || { cust_codes: [] });
      (can ? ok : denied).push(l);
    }
    const now = new Date().toISOString();
    try {
      db.exec('BEGIN');
      for (const l of ok) {
        db.prepare('UPDATE fc_lines SET status = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?')
          .run(to, to === 'approved' ? req.user.uid : null, to === 'approved' ? now : null, now, l.id);
        logHist(l, to === 'approved' ? 'approve' : 'reopen', l.qty, l.qty, null, req.user.uid);
      }
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); return bad(res, e.message, 500); }
    res.json({ changed: ok.length, denied: denied.length });
  }
  router.post('/approve', (req, res) => decide(req, res, 'approved'));
  router.post('/reopen', (req, res) => decide(req, res, 'draft'));

  // แถวเดียว + ครึ่งสัปดาห์ + สาขา (หน้าเว็บโหลดเมื่อกดขยายแถว) · planner อ่านแถว sales ได้ (ดูรายละเอียดสินค้าร่วม)
  const readable = (req, res) => {
    const line = db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(Number(req.params.id));
    if (!line) { bad(res, 'ไม่พบแถว', 404); return null; }
    const unit = unitFor(line.plan_key);
    const ok = unit && (isPlanner(req.user) || (line.plan_key !== TOTAL_KEY && canSeeUnit(resolveScope(db, req.user), unit)));
    if (!ok) { bad(res, 'ไม่มีสิทธิ์', 403); return null; }
    return { line, unit };
  };
  // ── ใบเคาะ → Forecast (lib/fcPromoSync.js) ──────────────────────────────────────────────────
  // รับยอดล่าสุดจากใบเคาะแทนยอดที่แก้เอง: ปลด manual_override แล้ว sync ใบนั้นใหม่ (กติกาล็อกงวด/เดือนที่ผ่านไปเหมือน sync ปกติ)
  router.post('/lines/:id/accept-promo', (req, res) => {
    const line = db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(Number(req.params.id));
    if (!line) return bad(res, 'ไม่พบแถว', 404);
    if (line.source !== 'promo_doc' || line.src_qty == null) return bad(res, 'แถวนี้ไม่ได้มาจากใบเคาะ');
    const unit = unitFor(line.plan_key);
    if (!unit) return bad(res, 'หน่วยวางแผนของแถวนี้ถูกเปลี่ยนระดับแล้ว', 409);
    const err = writeCheck(req.user, resolveScope(db, req.user), unit, line, period(line.ym));
    if (err) return bad(res, err, 403);
    db.prepare('UPDATE fc_lines SET manual_override = 0 WHERE id = ?').run(line.id);
    try { promoSync.syncDoc(db, line.promo_ref); }
    catch (e) { db.prepare('UPDATE fc_lines SET manual_override = 1 WHERE id = ?').run(line.id); return bad(res, e.message); }
    logHist(line, 'promo_accept', line.qty, line.src_qty, { draft_no: line.promo_ref }, req.user.uid);
    res.json({ line: db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(line.id) || null });
  });
  // หน้าใบเคาะ: สถานะการนำยอดเข้า Forecast · ดูได้: ผู้จัดการใบ / ผู้อนุมัติของใบ / planner / หัวหน้าฝ่ายขาย
  const promoHeader = no => db.prepare('SELECT * FROM promo_draft_headers WHERE draft_no = ?').get(String(no || ''));
  const canSeePromo = (h, u) => isPlanner(u) || SALES_MGR.includes(u.role) || promoRoles.canManageDraft(db, h, u)
    || String(h.approvers_json || '').includes(JSON.stringify(u.uid)) || String(h.approval_history_json || '').includes(JSON.stringify(u.uid));
  router.get('/promo-link/:draftNo', (req, res) => {
    const h = promoHeader(req.params.draftNo);
    if (!h) return bad(res, 'ไม่พบใบเคาะ', 404);
    if (!canSeePromo(h, req.user)) return bad(res, 'ไม่มีสิทธิ์ดูใบเคาะนี้', 403);
    res.json(promoSync.linkStatus(db, h.draft_no));
  });
  // เปิด/ปิด "นำยอดเข้า Forecast" ของใบที่ล็อกฟอร์มแล้ว (รออนุมัติ/อนุมัติแล้ว) → sync ทันที
  router.put('/promo-link/:draftNo', (req, res) => {
    const h = promoHeader(req.params.draftNo);
    if (!h) return bad(res, 'ไม่พบใบเคาะ', 404);
    if (!promoRoles.canManageDraft(db, h, req.user) && !PLANNER_MGR.includes(req.user.role)) return bad(res, 'เปลี่ยนได้เฉพาะผู้จัดการใบเคาะ / หัวหน้าฝ่ายวางแผน', 403);
    const on = req.body?.fc_link ? 1 : 0;
    db.prepare('UPDATE promo_draft_headers SET fc_link = ?, updated_by = ?, updated_at = ? WHERE draft_no = ?').run(on, req.user.uid, new Date().toISOString(), h.draft_no);
    try { promoSync.syncDoc(db, h.draft_no); } catch (e) { return bad(res, e.message); }
    res.json(promoSync.linkStatus(db, h.draft_no));
  });
  router.post('/promo-link/:draftNo/sync', (req, res) => {
    const h = promoHeader(req.params.draftNo);
    if (!h) return bad(res, 'ไม่พบใบเคาะ', 404);
    if (!promoRoles.canManageDraft(db, h, req.user) && !PLANNER_MGR.includes(req.user.role)) return bad(res, 'ส่งเข้า Forecast ได้เฉพาะผู้จัดการใบเคาะ / หัวหน้าฝ่ายวางแผน', 403);
    try { promoSync.syncDoc(db, h.draft_no); } catch (e) { return bad(res, e.message); }
    res.json(promoSync.linkStatus(db, h.draft_no));
  });

  router.get('/lines/:id', (req, res) => {
    const r = readable(req, res);
    if (!r) return;
    const { line, unit } = r;
    res.json({ ...line, alloc: allocRows(line.id),
      branches: unit.level === 'corporate' ? db.prepare('SELECT cust_code, share, is_manual FROM fc_branch_split WHERE line_id = ? ORDER BY share DESC').all(line.id) : null });
  });

  router.get('/lines/:id/history', (req, res) => {
    if (!readable(req, res)) return;
    res.json(db.prepare(`SELECT h.*, u.name AS by_name FROM fc_line_history h LEFT JOIN sc_users u ON u.uid = h.by_uid WHERE h.line_id = ? ORDER BY h.id DESC`).all(Number(req.params.id)));
  });

  // ── ภาพรวม (planner / ผู้บริหาร) ─────────────────────────────────────────────────────────
  // GET /consolidated?ym=&grain=month|week|half — ยอดสุดท้าย (v_fc_final) ราย sku × ช่วง + แยกแหล่ง
  router.get('/consolidated', requireRole(...PLANNER_ROLES, 'manager', 'sales_manager', 'sales_secretary'), (req, res) => {
    const ym = String(req.query.ym || ''), grain = ['month', 'week', 'half'].includes(req.query.grain) ? req.query.grain : 'half';
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    const col = grain === 'month' ? `'${ym}'` : grain === 'week' ? "substr(bucket, 1, length(bucket) - 1)" : 'bucket';
    const rows = db.prepare(`SELECT f.sku, ${col} AS period, SUM(f.qty) AS qty,
        SUM(CASE WHEN f.kind = 'promo' THEN f.qty ELSE 0 END) AS promo,
        SUM(CASE WHEN f.role_src = 'planner' THEN f.qty ELSE 0 END) AS planner,
        SUM(CASE WHEN f.role_src = 'sales' AND f.kind = 'base' AND c.class = 'mt_specific' THEN f.qty ELSE 0 END) AS sales_mt,
        SUM(CASE WHEN f.role_src = 'sales' AND f.kind = 'base' AND c.class = 'cust_specific' THEN f.qty ELSE 0 END) AS sales_store
      FROM v_fc_final f LEFT JOIN fc_sku_class c ON c.sku = f.sku WHERE f.ym = ? GROUP BY f.sku, period ORDER BY f.sku, period`).all(ym);
    const prod = products([...new Set(rows.map(r => r.sku))]);
    res.json({ ym, grain, rows: rows.map(r => ({ ...r, name: prod.get(r.sku)?.name || null, unit: prod.get(r.sku)?.unit || null })) });
  });

  // ยอดสุดท้ายราย SKU × ครึ่งสัปดาห์ (v_fc_final) สำหรับ Stock & Planning / แผนผลิต — ยอดรวมทั้งบริษัท ไม่มีรายลูกค้า
  // GET /final?from=YYYY-MM&to=YYYY-MM (ไม่เกิน 12 เดือน)
  router.get('/final', (req, res) => {
    const from = String(req.query.from || ''), to = String(req.query.to || from);
    if (!ymOk(from) || !ymOk(to) || to < from) return bad(res, 'from / to (YYYY-MM) is required');
    if (cal.addMonths(from, 12) <= to) return bad(res, 'ช่วงยาวเกิน 12 เดือน');
    const rows = db.prepare(`SELECT sku, ym, bucket, date_from, date_to, SUM(qty) AS qty, SUM(CASE WHEN kind = 'promo' THEN qty ELSE 0 END) AS promo
      FROM v_fc_final WHERE ym >= ? AND ym <= ? GROUP BY sku, ym, bucket, date_from, date_to ORDER BY sku, date_from`).all(from, to);
    res.json({ from, to, today: today(), rows: rows.map(r => ({ ...r, qty: Math.round(r.qty * 100) / 100, promo: Math.round(r.promo * 100) / 100 })) });
  });

  // ── จับคู่รหัสสินค้าในไฟล์ forecast ของห้าง/ลูกค้า ─────────────────────────────────────────────
  // map_key = ชื่อเครือ (หน่วย corporate) หรือ plan_key (ลูกค้ารายเดียว) · ใช้ร่วมกันทุกเดือน
  const mapKeyOf = unit => unit.corporate && unit.level === 'corporate' ? `C:${unit.corporate}` : unit.plan_key;
  router.get('/item-map', (req, res) => {
    const unit = unitFor(String(req.query.key || ''));
    if (!unit || unit.plan_key === TOTAL_KEY) return bad(res, 'ไม่พบหน่วยวางแผน', 404);
    if (!canSeeUnit(resolveScope(db, req.user), unit)) return bad(res, 'ไม่มีสิทธิ์ในลูกค้านี้', 403);
    res.json({ map_key: mapKeyOf(unit), rows: db.prepare('SELECT ext_code, sku, factor, ext_name, updated_at FROM fc_item_map WHERE map_key = ? ORDER BY ext_code').all(mapKeyOf(unit)) });
  });
  // PUT { key, rows: [{ ext_code, sku, factor?, ext_name? }] } · sku ว่าง = ลบคู่นั้น
  router.put('/item-map', (req, res) => {
    const unit = unitFor(String(req.body?.key || ''));
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!unit || unit.plan_key === TOTAL_KEY || !rows) return bad(res, 'key และ rows จำเป็น');
    if (!SALES_WRITE.has(req.user.role) || !canSeeUnit(resolveScope(db, req.user), unit)) return bad(res, 'ไม่มีสิทธิ์ในลูกค้านี้', 403);
    const mk = mapKeyOf(unit), now = new Date().toISOString();
    const known = db.prepare('SELECT 1 FROM products WHERE code = ? UNION ALL SELECT 1 FROM sales_lines_monthly WHERE sku = ? LIMIT 1');
    try {
      db.exec('BEGIN');
      for (const r of rows) {
        const ext = String(r?.ext_code ?? '').trim(), sku = String(r?.sku ?? '').trim(), factor = r?.factor == null || r.factor === '' ? 1 : Number(r.factor);
        if (!ext) throw new Error('รหัสในไฟล์ว่าง');
        if (!sku) { db.prepare('DELETE FROM fc_item_map WHERE map_key = ? AND ext_code = ?').run(mk, ext); continue; }
        if (!known.get(sku, sku)) throw new Error(`ไม่พบรหัสสินค้า ${sku} (คู่กับ ${ext})`);
        if (!Number.isFinite(factor) || factor <= 0) throw new Error(`ตัวคูณของ ${ext} ต้องมากกว่า 0`);
        db.prepare(`INSERT INTO fc_item_map (map_key, ext_code, sku, factor, ext_name, set_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(map_key, ext_code) DO UPDATE SET sku = excluded.sku, factor = excluded.factor, ext_name = COALESCE(excluded.ext_name, ext_name),
            set_by = excluded.set_by, updated_at = excluded.updated_at`).run(mk, ext, sku, factor, r.ext_name ? String(r.ext_name).slice(0, 200) : null, req.user.uid, now);
      }
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); return bad(res, e.message); }
    res.json({ map_key: mk, saved: rows.length });
  });

  // ── ความแม่นยำ: forecast เทียบขายจริง (เดือนที่ผ่านไปแล้ว หรือเดือนนี้ = ถึงวันนี้) ─────────────────────────
  // GET /accuracy?ym= → แถวราย หน่วยวางแผน × SKU (แถว sales) + แถวยอดรวมบริษัท (planner) · สรุปรายผู้กรอก
  //   WAPE = Σ|forecast − จริง| ÷ Σจริง (รายเดือน และรายครึ่งสัปดาห์) · bias = Σ(forecast − จริง) ÷ Σจริง (+ = forecast สูงไป)
  //   เดือนที่ยังไม่จบ: ใช้เฉพาะครึ่งสัปดาห์ที่ผ่านไปครบแล้ว ทั้งฝั่ง forecast และฝั่งจริง
  router.get('/accuracy', requireRole(...PLANNER_ROLES, 'manager', 'sales_manager', 'sales_secretary'), (req, res) => {
    const ym = String(req.query.ym || '');
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    const t = today();
    const done = cal.bucketsOfMonth(ym).filter(b => b.to < t);
    if (!done.length) return res.json({ ym, buckets: 0, rows: [], people: [], note: 'ยังไม่มีครึ่งสัปดาห์ที่ผ่านไปครบในเดือนนี้' });
    const doneKeys = new Set(done.map(b => b.key)), from = done[0].from, to = done[done.length - 1].to;
    const bucketOf = d => done.find(b => b.from <= d && b.to >= d)?.key;
    const pu = fb.planUnits(db);
    // ขายจริงราย หน่วยวางแผน × SKU × ครึ่งสัปดาห์ และรวมทั้งบริษัท
    const act = new Map(), actTot = new Map();
    const add = (m, k, b, q) => { const x = m.get(k) || m.set(k, { tot: 0, b: {} }).get(k); x.tot += q; x.b[b] = (x.b[b] || 0) + q; };
    for (const r of db.prepare(`SELECT cust_code, sku, d, SUM(qty_base) AS q FROM sales_lines_daily WHERE ${fb.EXCL_SQL} AND d >= ? AND d <= ? GROUP BY cust_code, sku, d`).all(from, to)) {
      const b = bucketOf(r.d); if (!b) continue;
      add(act, `${pu.unitOf(r.cust_code).plan_key}|${r.sku}`, b, r.q || 0);
      add(actTot, r.sku, b, r.q || 0);
    }
    const lines = db.prepare(`SELECT l.id, l.plan_key, l.sku, l.kind, l.role_src, l.qty, l.created_by, u.name AS by_name FROM fc_lines l
      LEFT JOIN sc_users u ON u.uid = l.created_by WHERE l.ym = ?`).all(ym);
    const allocOf = id => Object.fromEntries(db.prepare('SELECT bucket, qty FROM fc_alloc WHERE line_id = ?').all(id).filter(a => doneKeys.has(a.bucket)).map(a => [a.bucket, a.qty]));
    // รวมแถว base + promo ของหน่วยเดียวกัน (ยอดจริงไม่แยกโปร)
    const grp = new Map();
    for (const l of lines) {
      const k = `${l.role_src}|${l.plan_key}|${l.sku}`;
      const g = grp.get(k) || grp.set(k, { role_src: l.role_src, plan_key: l.plan_key, sku: l.sku, by: l.created_by, by_name: l.by_name, b: {} }).get(k);
      for (const [bk, q] of Object.entries(allocOf(l.id))) g.b[bk] = (g.b[bk] || 0) + q;
    }
    const prod = products([...new Set(lines.map(l => l.sku))]);
    const r2 = v => Math.round(v * 100) / 100;
    const rows = [...grp.values()].map(g => {
      const a = g.plan_key === TOTAL_KEY ? actTot.get(g.sku) : act.get(`${g.plan_key}|${g.sku}`);
      const fc = Object.values(g.b).reduce((x, y) => x + y, 0), actual = a?.tot || 0;
      const halfErr = done.reduce((x, b) => x + Math.abs((g.b[b.key] || 0) - (a?.b[b.key] || 0)), 0);
      return { role_src: g.role_src, plan_key: g.plan_key, unit_name: g.plan_key === TOTAL_KEY ? 'ยอดรวมทั้งบริษัท' : (unitFor(g.plan_key)?.name || g.plan_key),
        sku: g.sku, name: prod.get(g.sku)?.name || null, unit: prod.get(g.sku)?.unit || null, by: g.by, by_name: g.by_name,
        forecast: r2(fc), actual: r2(actual), err: r2(fc - actual), half_abs_err: r2(halfErr) };
    }).sort((x, y) => Math.abs(y.err) - Math.abs(x.err));
    // สรุปรายผู้กรอก
    const ppl = new Map();
    for (const r of rows) {
      const k = `${r.by}|${r.role_src}`;
      const p = ppl.get(k) || ppl.set(k, { uid: r.by, name: r.by_name, role_src: r.role_src, lines: 0, forecast: 0, actual: 0, abs_err: 0, half_abs_err: 0 }).get(k);
      p.lines++; p.forecast += r.forecast; p.actual += r.actual; p.abs_err += Math.abs(r.err); p.half_abs_err += r.half_abs_err;
    }
    const people = [...ppl.values()].map(p => ({ ...p, forecast: r2(p.forecast), actual: r2(p.actual),
      wape: p.actual > 0 ? r2(p.abs_err / p.actual * 100) : null, wape_half: p.actual > 0 ? r2(p.half_abs_err / p.actual * 100) : null,
      bias: p.actual > 0 ? r2((p.forecast - p.actual) / p.actual * 100) : null })).sort((a, b) => (b.wape ?? -1) - (a.wape ?? -1));
    res.json({ ym, buckets: done.length, of_buckets: cal.bucketsOfMonth(ym).length, from, to, rows, people });
  });

  // ติดตามการส่ง: ต่อผู้กรอก นับแถวตามสถานะ
  router.get('/progress', requireRole(...PLANNER_ROLES, 'manager', 'sales_manager', 'sales_secretary'), (req, res) => {
    const ym = String(req.query.ym || '');
    if (!ymOk(ym)) return bad(res, 'ym (YYYY-MM) is required');
    res.json({ ym, period: period(ym), rows: db.prepare(`SELECT l.created_by AS uid, u.name, u.department, l.role_src,
        COUNT(DISTINCT l.plan_key) AS units, SUM(l.status = 'draft') AS draft, SUM(l.status = 'submitted') AS submitted,
        SUM(l.status = 'approved') AS approved, SUM(l.changed_after_lock) AS changed_after_lock, MAX(l.updated_at) AS last_at
      FROM fc_lines l LEFT JOIN sc_users u ON u.uid = l.created_by WHERE l.ym = ? GROUP BY l.created_by, l.role_src ORDER BY u.department, u.name`).all(ym) });
  });

  // ── ประเภทสินค้า ─────────────────────────────────────────────────────────────────────────
  router.get('/sku-class', (req, res) => {
    const q = String(req.query.q || '').trim();
    const rows = db.prepare(`SELECT c.*, p.name, p.unit FROM fc_sku_class c LEFT JOIN products p ON p.code = c.sku
      ${q ? "WHERE c.sku LIKE '%' || ? || '%' OR p.name LIKE '%' || ? || '%'" : ''} ORDER BY c.class, c.sku LIMIT 3000`).all(...(q ? [q, q] : []));
    const pu = fb.planUnits(db);
    res.json(rows.map(r => ({ ...r, plan_name: r.plan_key ? (pu.units.get(r.plan_key)?.name || r.plan_key) : null })));
  });
  router.put('/sku-class', requireRole(...PLANNER_ROLES), (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!rows) return bad(res, 'rows จำเป็น');
    const up = db.prepare(`INSERT INTO fc_sku_class (sku, class, plan_key, source, set_by, updated_at) VALUES (?, ?, ?, 'manual', ?, ?)
      ON CONFLICT(sku) DO UPDATE SET class = excluded.class, plan_key = excluded.plan_key, source = 'manual', set_by = excluded.set_by, updated_at = excluded.updated_at`);
    const del = db.prepare('DELETE FROM fc_sku_class WHERE sku = ?');
    const now = new Date().toISOString();
    try {
      db.exec('BEGIN');
      for (const r of rows) {
        const sku = String(r?.sku || '').trim();
        if (!sku) throw new Error('ไม่มีรหัสสินค้า');
        if (r.class === null || r.class === 'auto') { del.run(sku); continue; } // กลับไปให้ระบบจัด
        if (!['mt_specific', 'cust_specific', 'shared'].includes(r.class)) throw new Error(`ประเภทของ ${sku} ไม่ถูกต้อง`);
        up.run(sku, r.class, r.class === 'shared' ? null : (r.plan_key || null), req.user.uid, now);
      }
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); return bad(res, e.message); }
    res.json({ saved: rows.length });
  });
  router.post('/sku-class/auto', requireRole(...PLANNER_ROLES), (req, res) => {
    try { res.json(fb.autoClassify(db, { by: req.user.uid })); } catch (e) { bad(res, e.message, 500); }
  });

  // ── เครือที่วางแผนระดับ corporate ─────────────────────────────────────────────────────────
  // GET → เครือที่มี ≥2 รหัส พร้อมสถานะ · PUT { corp, level: 'corporate'|'branch'|'default' }
  router.get('/corp-level', (req, res) => {
    const pu = fb.planUnits(db);
    const on = new Set(fb.getSetting(db, 'corp_level_corps', [])), off = new Set(fb.getSetting(db, 'branch_level_corps', []));
    const groups = new Map();
    for (const u of pu.units.values()) {
      if (!u.corporate) continue;
      const g = groups.get(u.corporate) || groups.set(u.corporate, { corp: u.corporate, codes: 0, level: 'customer', channel: u.channel }).get(u.corporate);
      g.codes += u.cust_codes.length;
      if (u.level === 'corporate') g.level = 'corporate';
    }
    res.json([...groups.values()].filter(g => g.codes >= 2)
      .map(g => ({ ...g, setting: on.has(g.corp) ? 'corporate' : off.has(g.corp) ? 'branch' : 'default' }))
      .sort((a, b) => b.codes - a.codes));
  });
  router.put('/corp-level', requireRole(...PLANNER_MGR), (req, res) => {
    const corp = String(req.body?.corp || '').trim(), level = req.body?.level;
    if (!corp || !['corporate', 'branch', 'default'].includes(level)) return bad(res, 'corp และ level (corporate|branch|default) จำเป็น');
    const pu0 = fb.planUnits(db);
    const keys = new Set([`C:${corp}`]);
    for (const u of pu0.units.values()) if (u.corporate === corp) { keys.add(u.plan_key); for (const c of u.cust_codes) keys.add(`K:${c}`); }
    const curYm = today().slice(0, 7);
    const used = db.prepare("SELECT COUNT(*) n FROM fc_lines WHERE ym >= ? AND plan_key IN (SELECT value FROM json_each(?))").get(curYm, JSON.stringify([...keys])).n;
    if (used) return bad(res, `${corp} มี forecast ของเดือนนี้เป็นต้นไปอยู่ ${used} แถว — ลบยอดเหล่านั้นก่อนเปลี่ยนระดับ (กันยอดนับซ้ำระหว่างระดับ corporate กับสาขา)`, 409);
    const on = new Set(fb.getSetting(db, 'corp_level_corps', [])), off = new Set(fb.getSetting(db, 'branch_level_corps', []));
    on.delete(corp); off.delete(corp);
    if (level === 'corporate') on.add(corp);
    if (level === 'branch') off.add(corp);
    const save = db.prepare(`INSERT INTO fc_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
    const now = new Date().toISOString();
    save.run('corp_level_corps', JSON.stringify([...on]), req.user.uid, now);
    save.run('branch_level_corps', JSON.stringify([...off]), req.user.uid, now);
    fb.clearUnitCache();
    res.json({ corp, level });
  });

  // ── วันหยุด (ไม่ลงยอดในวันนั้น) ───────────────────────────────────────────────────────────
  router.get('/holidays', (req, res) => {
    const year = String(req.query.year || new Date().getFullYear());
    res.json(db.prepare("SELECT * FROM fc_holidays WHERE d LIKE ? || '-%' ORDER BY d").all(year));
  });
  router.put('/holidays', requireRole(...PLANNER_MGR), (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!rows) return bad(res, 'rows จำเป็น');
    try {
      db.exec('BEGIN');
      for (const r of rows) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r?.d || ''))) throw new Error(`วันที่ไม่ถูกต้อง: ${r?.d}`);
        if (r.remove) db.prepare('DELETE FROM fc_holidays WHERE d = ?').run(r.d);
        else db.prepare('INSERT INTO fc_holidays (d, label, updated_by) VALUES (?, ?, ?) ON CONFLICT(d) DO UPDATE SET label = excluded.label, updated_by = excluded.updated_by').run(r.d, r.label || null, req.user.uid);
      }
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); return bad(res, e.message); }
    res.json({ saved: rows.length });
  });

  return router;
};
module.exports.TOTAL_KEY = TOTAL_KEY;
