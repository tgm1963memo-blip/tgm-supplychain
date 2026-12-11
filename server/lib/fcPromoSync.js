'use strict';

// ใบเคาะราคา → Sales Forecast อัตโนมัติ (2026-12-11, แผนที่ผู้ใช้อนุมัติ)
//   ยอดในใบเคาะ (promo_drafts.estimated_qty, ช่อง "Forecast / ประมาณการจำนวน") = ยอดขายรวมช่วงโปรของ SKU ทั้งใบ
//   (รวมยอดปกติ) → แถวโปรใน forecast = ส่วนเพิ่ม = ยอดรวม − ยอดปกติช่วงวันโปร (เฉลี่ย 3 เดือน × น้ำหนักวันส่งของ)
//   เพราะ v_fc_final บวกแถวโปรเพิ่มจากยอดปกติเสมอ — ใส่ยอดรวมตรงๆ จะนับยอดปกติซ้ำ
//   เข้าเมื่อใบเคาะอนุมัติครบ (approved / keyed_to_express) และติ๊ก fc_link · ยกเลิก/ไม่อนุมัติ/เรียกกลับ/ลบ/เอาติ๊กออก = ถอน
//   เซลส์แก้ยอดในหน้า Forecast เอง (manual_override) → ไม่ทับ แต่เก็บยอดใบเคาะล่าสุดไว้ใน src_qty ให้กดรับได้
//   เดือนที่ผ่านไปแล้วไม่แตะ · งวดล็อก = เปลี่ยนเฉพาะครึ่งสัปดาห์ที่ยังไม่ถึง
const crypto = require('crypto');
const cal = require('./fcCalendar');
const fb = require('./fcBaseline');
const { fcWriter, today, thisYm } = require('./fcWrite');

const LIVE = ['approved', 'keyed_to_express'];
const BY = 'system:promo';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const pj = s => { try { return JSON.parse(s); } catch { return null; } };
const roundTo = (x, dec) => Math.round(x * 10 ** dec) / 10 ** dec;
const monthEnd = ym => cal.bucketsOfMonth(ym).slice(-1)[0].to;

function docRows(db, draftNo) {
  return db.prepare(`SELECT d.cust_code, d.sku, d.estimated_qty AS est,
      COALESCE(NULLIF(d.start_date, ''), h.start_date) AS s, COALESCE(NULLIF(d.due_date, ''), h.due_date) AS e
    FROM promo_drafts d JOIN promo_draft_headers h ON h.draft_no = d.draft_no WHERE d.draft_no = ?
    ORDER BY d.sku, d.cust_code`).all(draftNo);
}

// ลายนิ้วมือของสิ่งที่มีผลต่อ forecast — เปลี่ยน = ต้อง sync ใหม่
function fingerprint(h, rows) {
  const key = h ? [h.status, h.fc_link, h.cancelled_skus_json || '', rows.map(r => [r.cust_code, r.sku, r.est, r.s, r.e])] : ['deleted'];
  return crypto.createHash('sha1').update(JSON.stringify(key)).digest('hex');
}

function whyInactive(h) {
  if (!h) return 'ใบเคาะถูกลบ';
  if (!h.fc_link) return 'เอาติ๊ก "นำยอดเข้า Forecast" ออกแล้ว';
  if (h.status === 'cancelled') return 'ใบเคาะถูกยกเลิก';
  if (h.status === 'rejected') return 'ใบเคาะไม่ได้รับอนุมัติ';
  if (h.status === 'draft') return 'ใบเคาะถูกเรียกกลับ/แก้ไข';
  return 'ใบเคาะยังไม่อนุมัติครบ';
}

// คำนวณแถวเป้าหมายของใบ (ไม่เขียน) → { targets: Map("ym|plan_key|sku" → {...}), skipped, active, header }
//   force = คำนวณแม้ใบยังไม่อนุมัติ (ใช้แสดงส่วนเพิ่มเป็นค่าแนะนำของใบที่รออนุมัติ)
function planDoc(db, draftNo, { force = false } = {}) {
  const W = fcWriter(db);
  const h = db.prepare('SELECT * FROM promo_draft_headers WHERE draft_no = ?').get(draftNo) || null;
  const rows = h ? docRows(db, draftNo) : [];
  const active = !!(h && h.fc_link && LIVE.includes(h.status));
  const targets = new Map(), skipped = [];
  if (!h || (!active && !force)) return { header: h, rows, active, targets, skipped };
  const cancelled = new Set(pj(h.cancelled_skus_json) || []);
  const pu = fb.planUnits(db);
  const lf = fb.lastFullMonth();
  const base = [cal.addMonths(lf, -2), lf];
  const exists = db.prepare('SELECT 1 FROM products WHERE code = ? UNION ALL SELECT 1 FROM sales_lines_monthly WHERE sku = ? LIMIT 1');
  const avgOf = (codes, sku) => (db.prepare(`SELECT SUM(qty_base) AS q FROM sales_lines_monthly WHERE ${fb.EXCL_SQL}
    AND ym >= ? AND ym <= ? AND sku = ? AND cust_code IN (SELECT value FROM json_each(?))`).get(base[0], base[1], sku, JSON.stringify(codes))?.q || 0) / 3;
  const bySku = new Map();
  for (const r of rows) {
    const g = bySku.get(r.sku) || bySku.set(r.sku, { sku: r.sku, est: null, s: null, e: null, codes: new Set() }).get(r.sku);
    const est = Number(r.est);
    if (Number.isFinite(est) && est > 0) g.est = Math.max(g.est || 0, est); // ยอดต่อ SKU ทั้งใบ ซ้ำทุกแถวสาขา → MAX ไม่ใช่ SUM
    if (r.s && (!g.s || r.s < g.s)) g.s = r.s;
    if (r.e && (!g.e || r.e > g.e)) g.e = r.e;
    g.codes.add(r.cust_code);
  }
  for (const g of bySku.values()) {
    if (cancelled.has(g.sku)) { skipped.push({ sku: g.sku, why: 'ยกเลิกสินค้านี้ในใบเคาะแล้ว' }); continue; }
    if (!(g.est > 0)) { skipped.push({ sku: g.sku, why: 'ไม่ได้ใส่ยอดคาดการณ์' }); continue; }
    if (!DATE_RE.test(g.s || '') || !DATE_RE.test(g.e || '') || g.s > g.e) { skipped.push({ sku: g.sku, why: 'วันที่โปรไม่ครบ/ไม่ถูกต้อง' }); continue; }
    if (!exists.get(g.sku, g.sku)) { skipped.push({ sku: g.sku, why: 'ไม่พบรหัสสินค้าในระบบ' }); continue; }
    const dec = cal.decimalsFor(g.est);
    // หน่วยวางแผนของสาขาในใบ (สาขาของเครือ MT รวมเป็นแถว corporate เดียว) · แบ่งยอดตามยอดขาย 3 เดือนของ SKU นี้
    const units = new Map();
    for (const c of g.codes) {
      const u = pu.unitOf(c);
      (units.get(u.plan_key) || units.set(u.plan_key, { unit: u, codes: [] }).get(u.plan_key)).codes.push(c);
    }
    const list = [...units.values()].map(x => ({ ...x, avg3: avgOf(x.codes, g.sku) }));
    const totAvg = list.reduce((s, x) => s + x.avg3, 0);
    // วันโปรแยกเดือน
    const days = [];
    for (let d = new Date(`${g.s}T00:00:00Z`), end = new Date(`${g.e}T00:00:00Z`); d <= end && days.length < 800; d.setUTCDate(d.getUTCDate() + 1)) {
      days.push({ date: d.toISOString().slice(0, 10), dow: d.getUTCDay() });
    }
    const months = [...new Set(days.map(d => d.date.slice(0, 7)))];
    const hol = new Map(months.map(m => [m, W.holidaysOf(m)]));
    for (const x of list) {
      // สาขาในใบไม่เคยขายสินค้านี้ แต่สาขาอื่นของหน่วยเดียวกันขาย → ยอดปกติ = 0 ทั้งก้อนกลายเป็นส่วนเพิ่ม (อาจใส่สาขาผิด)
      const noHist = !(x.avg3 > 0) && x.unit.cust_codes.length > x.codes.length && avgOf(x.unit.cust_codes, g.sku) > 0
        ? `สาขาในใบเคาะไม่มียอดขายสินค้านี้ใน 3 เดือน (สาขาอื่นของ ${x.unit.name} มี) — ยอดปกติ = 0 ตรวจสอบสาขาในใบ` : null;
      const share = totAvg > 0 ? x.avg3 / totAvg : 1 / list.length;
      const estU = g.est * share;
      const dwRaw = W.dowFor(x.unit);
      const dw = Array.isArray(dwRaw) && dwRaw.some(v => v > 0) ? dwRaw : cal.DEFAULT_DOW;
      const wOf = (d, m) => (hol.get(m).has(d.date) ? 0 : dw[d.dow]);
      let wTot = days.reduce((s, d) => s + wOf(d, d.date.slice(0, 7)), 0);
      const byCount = !(wTot > 0);
      if (byCount) wTot = days.length;
      for (const m of months) {
        const mDays = days.filter(d => d.date.startsWith(m));
        const wm = byCount ? mDays.length : mDays.reduce((s, d) => s + wOf(d, m), 0);
        const allDays = cal.bucketsOfMonth(m).flatMap(b => b.days);
        const monthW = allDays.reduce((s, d) => s + (hol.get(m).has(d.date) ? 0 : dw[d.dow]), 0);
        const total = roundTo(estU * wm / wTot, dec);
        const normal = roundTo(monthW > 0 ? x.avg3 * (byCount ? mDays.length / allDays.length : wm / monthW) : 0, dec);
        const inc = Math.max(0, roundTo(total - normal, dec));
        targets.set(`${m}|${x.unit.plan_key}|${g.sku}`, {
          ym: m, unit: x.unit, codes: x.codes, sku: g.sku, total, normal, inc,
          from: g.s > `${m}-01` ? g.s : `${m}-01`, to: g.e < monthEnd(m) ? g.e : monthEnd(m),
          note: total < normal ? 'ยอดโปรต่ำกว่ายอดขายปกติช่วงเดียวกัน — ส่วนเพิ่ม = 0' : noHist,
        });
      }
    }
  }
  return { header: h, rows, active, targets, skipped };
}

// sync ใบเดียว (transaction เดียว) → summary · force = ไม่สนลายนิ้วมือ (ปุ่ม "ส่งเข้า Forecast ใหม่")
function syncDoc(db, draftNo) {
  const W = fcWriter(db);
  const cur = thisYm(), t = today(), now = new Date().toISOString();
  const plan = planDoc(db, draftNo);
  const h = plan.header;
  const reason = plan.active ? null : whyInactive(h);
  const summary = { draft_no: draftNo, doc_no: h?.doc_no || null, active: plan.active, reason, synced_at: now, items: [], skipped: plan.skipped, withdrawn: [] };
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare("SELECT * FROM fc_lines WHERE kind = 'promo' AND promo_ref = ? AND role_src = 'sales'").all(draftNo);
    const exBy = new Map(existing.map(l => [`${l.ym}|${l.plan_key}|${l.sku}`, l]));
    const upSrc = db.prepare('UPDATE fc_lines SET src_qty = ?, src_total = ?, src_normal = ?, src_note = ? WHERE id = ?');
    // ช่องที่เริ่มไปแล้วของงวดที่ล็อก = ตรึงไว้ ใช้เป็น manual ตอนแบ่งยอดใหม่
    const pastOf = line => Object.fromEntries(W.allocRows(line.id).filter(a => a.from <= t).map(a => [a.key, a.qty]));
    function realloc(line, unit, codes, locked) {
      if (!locked) {
        const manual = Object.fromEntries(db.prepare('SELECT bucket, qty FROM fc_alloc WHERE line_id = ? AND is_manual = 1').all(line.id).map(a => [a.bucket, a.qty]));
        W.writeAlloc(line, unit, manual);
      } else {
        const past = pastOf(line);
        const pastSum = Object.values(past).reduce((s, v) => s + v, 0);
        if (line.qty < pastSum) line.qty = pastSum; // ลดต่ำกว่าที่ผ่านไปแล้วไม่ได้
        try { W.writeAlloc(line, unit, past, true); }
        catch { line.qty = pastSum; W.writeAlloc({ ...line, promo_from: null, promo_to: null }, unit, past, true); }
        db.prepare('UPDATE fc_lines SET qty = ?, changed_after_lock = 1 WHERE id = ?').run(line.qty, line.id);
      }
      W.writeBranches(line, unit, codes);
    }
    for (const [k, tg] of plan.targets) {
      if (tg.ym < cur) continue; // เดือนที่ผ่านไปแล้วไม่แตะ
      const locked = W.period(tg.ym).status === 'locked';
      let ex = exBy.get(k);
      exBy.delete(k);
      const item = { ym: tg.ym, plan_key: tg.unit.plan_key, unit_name: tg.unit.name, sku: tg.sku, total: tg.total, normal: tg.normal, inc: tg.inc, note: tg.note };
      if (!ex) {
        if (locked && tg.to < t) { item.skipped = 'ช่วงโปรในงวดที่ล็อกผ่านไปแล้ว'; summary.items.push(item); continue; }
        const from = locked && tg.from < t ? t : tg.from;
        const prodUnit = db.prepare('SELECT unit FROM products WHERE code = ?').get(tg.sku)?.unit || null;
        const id = Number(db.prepare(`INSERT INTO fc_lines (ym, plan_key, level, corporate, cust_code, sku, unit, qty, kind, promo_ref, promo_from, promo_to,
            role_src, status, source, src_qty, src_total, src_normal, src_note, changed_after_lock, created_by, updated_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'promo', ?, ?, ?, 'sales', 'submitted', 'promo_doc', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(tg.ym, tg.unit.plan_key, tg.unit.level, tg.unit.corporate, tg.unit.cust_code, tg.sku, prodUnit, tg.inc, draftNo, from, tg.to,
            tg.inc, tg.total, tg.normal, tg.note, locked ? 1 : 0, BY, BY, now, now).lastInsertRowid);
        const line = db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(id);
        W.writeAlloc(line, tg.unit);
        W.writeBranches(line, tg.unit, tg.codes);
        W.logHist(line, 'promo_create', null, tg.inc, { draft_no: draftNo, total: tg.total, normal: tg.normal }, BY);
        item.qty = tg.inc; item.action = 'create';
      } else if (ex.source !== 'promo_doc' || ex.manual_override) {
        // เซลส์กรอก/แก้เอง → ไม่ทับยอด เก็บยอดใบเคาะล่าสุดไว้ให้กดรับ
        const override = ex.source !== 'promo_doc' ? (Math.abs(ex.qty - tg.inc) > 1e-9 ? 1 : 0) : 1;
        db.prepare(`UPDATE fc_lines SET source = 'promo_doc', manual_override = ?, src_qty = ?, src_total = ?, src_normal = ?, src_note = ? WHERE id = ?`)
          .run(override, tg.inc, tg.total, tg.normal, tg.note, ex.id);
        if (ex.promo_from !== tg.from || ex.promo_to !== tg.to) {
          const line = { ...ex, promo_from: locked && tg.from < t ? t : tg.from, promo_to: tg.to };
          db.prepare('UPDATE fc_lines SET promo_from = ?, promo_to = ? WHERE id = ?').run(line.promo_from, line.promo_to, ex.id);
          realloc(line, tg.unit, tg.codes, locked);
        }
        if (ex.src_qty !== tg.inc) W.logHist(ex, 'promo_src', ex.src_qty, tg.inc, { draft_no: draftNo, kept_qty: ex.qty }, BY);
        item.qty = ex.qty; item.override = !!override; item.action = 'kept';
      } else {
        const changed = Math.abs(ex.qty - tg.inc) > 1e-9 || ex.promo_from !== tg.from || ex.promo_to !== tg.to;
        upSrc.run(tg.inc, tg.total, tg.normal, tg.note, ex.id);
        if (changed) {
          const line = { ...ex, qty: tg.inc, promo_from: locked && tg.from < t ? t : tg.from, promo_to: tg.to };
          db.prepare('UPDATE fc_lines SET qty = ?, promo_from = ?, promo_to = ?, updated_by = ?, updated_at = ? WHERE id = ?')
            .run(line.qty, line.promo_from, line.promo_to, BY, now, ex.id);
          realloc(line, tg.unit, tg.codes, locked);
          W.logHist(ex, 'promo_sync', ex.qty, line.qty, { draft_no: draftNo, total: tg.total, normal: tg.normal }, BY);
          item.qty = line.qty; item.action = 'update';
        } else { item.qty = ex.qty; item.action = 'same'; }
      }
      summary.items.push(item);
    }
    // แถวเดิมที่ไม่อยู่ในผลใหม่ (ใบไม่ active / เปลี่ยนเดือน / เอาสินค้าออก) → ถอน
    for (const ex of exBy.values()) {
      if (ex.source !== 'promo_doc' || ex.ym < cur) continue;
      const why = reason || 'ไม่อยู่ในใบเคาะแล้ว (เปลี่ยนวัน/สินค้า/ลูกค้า)';
      const w = { ym: ex.ym, plan_key: ex.plan_key, sku: ex.sku, qty: ex.qty, why };
      if (ex.manual_override) {
        upSrc.run(0, null, null, `${why} — ตรวจสอบยอดที่แก้เอง`, ex.id);
        w.action = 'kept_manual';
      } else if (W.period(ex.ym).status === 'locked') {
        const past = pastOf(ex), pastSum = Object.values(past).reduce((s, v) => s + v, 0);
        if (pastSum > 0) {
          const unit = W.unitFor(ex.plan_key);
          const line = { ...ex, qty: pastSum };
          db.prepare('UPDATE fc_lines SET qty = ?, src_qty = 0, src_note = ?, changed_after_lock = 1, updated_by = ?, updated_at = ? WHERE id = ?')
            .run(pastSum, `${why} — คงยอดครึ่งสัปดาห์ที่ผ่านไปแล้ว`, BY, now, ex.id);
          if (unit) W.writeAlloc(line, unit, past, true);
          w.action = 'reduce_to_past';
        } else { db.prepare('DELETE FROM fc_lines WHERE id = ?').run(ex.id); w.action = 'delete'; }
      } else { db.prepare('DELETE FROM fc_lines WHERE id = ?').run(ex.id); w.action = 'delete'; }
      W.logHist(ex, 'promo_withdraw', ex.qty, w.action === 'delete' ? null : (w.action === 'kept_manual' ? ex.qty : null), { draft_no: draftNo, why, action: w.action }, BY);
      summary.withdrawn.push(w);
    }
    db.prepare(`INSERT INTO fc_promo_sync (draft_no, fp, synced_at, summary_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(draft_no) DO UPDATE SET fp = excluded.fp, synced_at = excluded.synced_at, summary_json = excluded.summary_json`)
      .run(draftNo, fingerprint(h, plan.rows), now, JSON.stringify(summary));
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
  return summary;
}

// กระทบยอดทุกใบที่อาจเปลี่ยน: ใบที่อนุมัติ+ติ๊กและโปรยังไม่จบ, ใบที่มีแถวใน forecast เดือนนี้ขึ้นไป, ใบที่ sync แล้วแต่ถูกลบ
// sync เฉพาะใบที่ลายนิ้วมือเปลี่ยน → เรียกบ่อยได้
function reconcile(db, { log = () => {} } = {}) {
  const ms = `${thisYm()}-01`;
  const nos = new Set([
    ...db.prepare(`SELECT draft_no FROM promo_draft_headers WHERE status IN ('approved', 'keyed_to_express') AND fc_link = 1
      AND (due_date IS NULL OR due_date = '' OR due_date >= ? OR draft_no IN (SELECT draft_no FROM promo_drafts WHERE due_date >= ?))`).all(ms, ms).map(r => r.draft_no),
    ...db.prepare("SELECT DISTINCT promo_ref AS draft_no FROM fc_lines WHERE source = 'promo_doc' AND promo_ref <> '' AND ym >= ?").all(ms.slice(0, 7)).map(r => r.draft_no),
  ]);
  const fpOf = db.prepare('SELECT fp FROM fc_promo_sync WHERE draft_no = ?');
  const out = [];
  for (const no of nos) {
    const h = db.prepare('SELECT * FROM promo_draft_headers WHERE draft_no = ?').get(no) || null;
    const fp = fingerprint(h, h ? docRows(db, no) : []);
    if (fpOf.get(no)?.fp === fp) continue;
    try { out.push(syncDoc(db, no)); }
    catch (e) { log(`[fcPromoSync] ${no}: ${e.message}`); }
  }
  return out;
}

// ผล sync ล่าสุดของใบ + แถวใน forecast ปัจจุบัน (หน้าใบเคาะ)
function linkStatus(db, draftNo) {
  const h = db.prepare('SELECT draft_no, doc_no, status, fc_link FROM promo_draft_headers WHERE draft_no = ?').get(draftNo);
  const s = db.prepare('SELECT synced_at, summary_json FROM fc_promo_sync WHERE draft_no = ?').get(draftNo);
  const lines = db.prepare(`SELECT id, ym, plan_key, sku, qty, src_qty, src_total, src_normal, src_note, manual_override, status, changed_after_lock
    FROM fc_lines WHERE kind = 'promo' AND promo_ref = ? AND source = 'promo_doc' ORDER BY ym, plan_key, sku`).all(draftNo);
  return { header: h || null, active: !!(h && h.fc_link && LIVE.includes(h.status)), synced_at: s?.synced_at || null, summary: s ? pj(s.summary_json) : null, lines };
}

module.exports = { LIVE, planDoc, syncDoc, reconcile, linkStatus, fingerprint };
