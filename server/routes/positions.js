const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const positions = require('../lib/positions');

// ตำแหน่งและสิทธิ์ (2026-12-25) — หน้า "ผู้ใช้และสิทธิ์" · กติกาอยู่ที่ lib/positions.js
//   GET admin ใช้เลือกตำแหน่งให้ผู้ใช้ · แก้ตำแหน่งได้เฉพาะ superadmin (เท่ากับหน้า "สิทธิ์การใช้งาน" เดิม)
module.exports = function positionsRoutes(db) {
  const router = express.Router();
  router.use(requireAuth(db), requireRole('superadmin', 'admin'));
  const run = fn => (req, res) => { try { res.json(fn(req)); } catch (e) { res.status(e.status || 400).json({ error: e.message }); } };
  const superOnly = requireRole('superadmin');
  router.get('/', run(() => positions.overview(db)));
  router.put('/', superOnly, run(req => positions.save(db, req.body?.items, req.user)));
  router.delete('/', superOnly, run(req => positions.remove(db, String(req.query.key || ''), req.user)));
  return router;
};
