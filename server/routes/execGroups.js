'use strict';

// กลุ่มลูกค้ารายงานผู้บริหาร (2026-12-18, ผู้ใช้ขอ — role report_admin แก้เองได้ ไม่ต้องรอแก้มาสเตอร์ไฟล์ + restart)
// ค่าตั้งต้น = มาสเตอร์ไฟล์ฝ่ายขาย (db/data/weekly-report-master-groups.json) · แก้รายรหัสเก็บที่ exec_customer_groups (ทับมาสเตอร์)
// มีผลกับรายงาน LINE รายวัน / รายสัปดาห์ทั้ง 2 แบบ / Excel สิ้นเดือน ทันที (lib/masterGroupSales.js classifier อ่านทุกครั้งที่สร้างรายงาน)
//   GET    /api/exec_groups?q=&type=&grp=&source=override|master|none&limit=   ค้นลูกค้า + กลุ่มปัจจุบัน + ที่มา
//   GET    /api/exec_groups/options                                         ประเภท/กลุ่มที่มีอยู่ (dropdown) + ประเภทอยู่ฉบับไหน
//   GET    /api/exec_groups/unknown?from=&to=                               รหัสที่มียอดในช่วงแต่ยังไม่อยู่ในมาสเตอร์ (ตั้งต้น = ต้นเดือนถึงวันนี้)
//   PUT    /api/exec_groups/:code   { type, grp, note? }                    ตั้งกลุ่มเอง
//   DELETE /api/exec_groups/:code                                           ล้างค่าที่ตั้งเอง กลับไปใช้มาสเตอร์

const express = require('express');
const mgs = require('../lib/masterGroupSales');
const { loadConfig } = require('../lib/weeklyGroupReport');

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LEN = 100;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ประเภทในมาสเตอร์ → 'shop' | 'mt' | null (ไม่อยู่ในรายงานรายสัปดาห์ เช่น ค่าใส้กรอก)
function sideResolver() {
  const cfg = loadConfig();
  return (type) => {
    for (const side of Object.keys(cfg.sides)) if ((cfg.sides[side].types || []).some((t) => t.match.includes(type))) return side;
    return null;
  };
}

function nameLookup(db) {
  const names = new Map();
  for (const r of db.prepare('SELECT code, name FROM customers').all()) names.set(r.code, r.name);
  for (const r of db.prepare("SELECT code, name FROM customer_profiles WHERE name IS NOT NULL AND name <> ''").all()) if (!names.has(r.code)) names.set(r.code, r.name);
  return names;
}

module.exports = function execGroups(db) {
  const router = express.Router();
  const bad = (res, msg, status = 400) => res.status(status).json({ error: msg });

  router.get('/options', (req, res) => {
    const master = mgs.loadMaster();
    const sideOf = sideResolver();
    const byType = new Map();
    const put = (t, g) => {
      t = mgs.clean(t); g = mgs.clean(g);
      if (!t) return;
      if (!byType.has(t)) byType.set(t, new Set());
      if (g) byType.get(t).add(g);
    };
    for (const [code, g] of master.groups) put(master.types.get(code) || mgs.DEFAULT_TYPE, g);
    for (const o of mgs.loadOverrides(db).values()) put(o.type, o.grp);
    const types = [...byType].map(([type, groups]) => ({ type, side: sideOf(type), groups: [...groups].sort((a, b) => a.localeCompare(b, 'th')) }))
      .sort((a, b) => (a.side ? 0 : 1) - (b.side ? 0 : 1) || a.type.localeCompare(b.type, 'th'));
    const cfg = loadConfig();
    res.json({ types, sides: Object.fromEntries(Object.entries(cfg.sides).map(([k, v]) => [k, v.title])) });
  });

  router.get('/', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const type = String(req.query.type || ''), grp = String(req.query.grp || ''), source = String(req.query.source || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);
    const master = mgs.loadMaster();
    const overrides = mgs.loadOverrides(db);
    const classify = mgs.classifier(db, master, overrides);
    const names = nameLookup(db);
    const sideOf = sideResolver();
    // รหัสที่ค้นได้: ทุกรหัสในมาสเตอร์/ที่ตั้งเอง + (เมื่อพิมพ์ค้น) ลูกค้าในระบบที่ยังไม่มีกลุ่ม
    const codes = new Set([...master.groups.keys(), ...overrides.keys()]);
    if (q) for (const code of names.keys()) codes.add(code);
    const counts = { shop: 0, mt: 0, none: 0, override: 0 };
    const rows = [];
    for (const code of codes) {
      const c = classify(code);
      const side = sideOf(c.type);
      if (master.groups.has(code) || overrides.has(code)) {
        counts[side || 'none']++;
        if (c.source === 'override') counts.override++;
      }
      if (type && c.type !== type) continue;
      if (grp && c.group !== grp) continue;
      if (source && c.source !== source) continue;
      const name = names.get(code) || '';
      if (q && !code.toLowerCase().includes(q) && !name.toLowerCase().includes(q)) continue;
      const o = overrides.get(code);
      rows.push({
        code, name, type: c.type, grp: c.group, side, source: c.source,
        ...(o ? { master_type: master.types.get(code) || null, master_grp: master.groups.get(code) || null } : {}),
      });
    }
    rows.sort((a, b) => (a.source === 'override' ? 0 : 1) - (b.source === 'override' ? 0 : 1) || a.code.localeCompare(b.code));
    const notes = new Map(db.prepare('SELECT cust_code, note, updated_by, updated_at FROM exec_customer_groups').all().map((r) => [r.cust_code, r]));
    res.json({
      total: rows.length, counts,
      rows: rows.slice(0, limit).map((r) => (notes.has(r.code) ? { ...r, ...notes.get(r.code), cust_code: undefined } : r)),
    });
  });

  router.get('/unknown', (req, res) => {
    const today = new Date();
    const from = String(req.query.from || ymd(new Date(today.getFullYear(), today.getMonth(), 1)));
    const to = String(req.query.to || ymd(today));
    if (!YMD_RE.test(from) || !YMD_RE.test(to) || from > to || from.slice(0, 4) !== to.slice(0, 4)) return bad(res, 'วันที่ไม่ถูกต้อง — ต้องอยู่ในปีเดียวกัน');
    try {
      const classify = mgs.classifier(db);
      const names = nameLookup(db);
      const rows = [];
      for (const [code, amount] of mgs.salesByCustomer(db, { from, to, consi: true })) {
        const c = classify(code);
        if (c.known || Math.abs(amount) < 0.005) continue;
        rows.push({ code, name: names.get(code) || '', grp: c.group, type: c.type, amount });
      }
      rows.sort((a, b) => b.amount - a.amount);
      res.json({ from, to, rows });
    } catch (e) { bad(res, e.message, 500); }
  });

  router.put('/:code', (req, res) => {
    const code = String(req.params.code || '').trim();
    const b = req.body || {};
    const type = mgs.clean(b.type), grp = mgs.clean(b.grp);
    const note = b.note == null ? null : String(b.note).trim().slice(0, 300) || null;
    if (!code || code.length > 40) return bad(res, 'รหัสลูกค้าไม่ถูกต้อง');
    if (!type || !grp) return bad(res, 'เลือกประเภทและกลุ่มลูกค้า');
    if (type.length > MAX_LEN || grp.length > MAX_LEN) return bad(res, `ชื่อประเภท/กลุ่มยาวได้ไม่เกิน ${MAX_LEN} ตัวอักษร`);
    db.prepare(`INSERT INTO exec_customer_groups (cust_code, type, grp, note, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(cust_code) DO UPDATE SET type = excluded.type, grp = excluded.grp, note = excluded.note,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at`).run(code, type, grp, note, req.user?.uid || null);
    res.json({ ok: true, code, type, grp, side: sideResolver()(type) });
  });

  router.delete('/:code', (req, res) => {
    const r = db.prepare('DELETE FROM exec_customer_groups WHERE cust_code = ?').run(String(req.params.code || ''));
    if (!r.changes) return bad(res, 'รหัสนี้ไม่ได้ตั้งกลุ่มเองไว้', 404);
    res.json({ ok: true });
  });

  return router;
};
