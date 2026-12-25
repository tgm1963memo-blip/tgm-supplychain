'use strict';

// /api/_deploy — รับโค้ด server จากเครื่องพัฒนา (2026-12-21) · รายละเอียดดู lib/serverDeploy.js
// ยืนยันตัวด้วย header x-deploy-token = DEPLOY_TOKEN ใน server/.env (ยาวอย่างน้อย 32 ตัว) · ไม่ตั้ง = ปิด (404)
// ไฟล์นี้ deploy ผ่านช่องทางนี้ไม่ได้ (PROTECTED) — แก้แล้วต้องลงด้วยมือ

const express = require('express');
const crypto = require('crypto');
const dep = require('../lib/serverDeploy');

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

module.exports = function serverDeployRouter({ serverDir, exit = () => process.exit(0), tokenEnv = () => process.env.DEPLOY_TOKEN } = {}) {
  const router = express.Router();

  router.use((req, res, next) => {
    const want = tokenEnv() || '';
    if (want.length < 32) return res.status(404).json({ error: 'Not found' });
    const got = req.get('x-deploy-token') || '';
    if (!crypto.timingSafeEqual(digest(got), digest(want))) {
      console.warn(`[deploy] token ไม่ถูก จาก ${req.ip} ${req.method} ${req.originalUrl}`);
      return setTimeout(() => res.status(401).json({ error: 'Unauthorized' }), 1000); // หน่วงกันเดาถี่
    }
    next();
  });

  router.get('/manifest', (req, res) => res.json({ files: dep.manifest(serverDir), protected: dep.PROTECTED, pid: process.pid, uptime: process.uptime() }));
  router.get('/status', (req, res) => res.json({ ...dep.status(serverDir), pid: process.pid, uptime: process.uptime() }));

  const restartSoon = (res, out) => {
    res.json(out);
    if (out.restart) {
      console.log(`[deploy] ${out.id || 'rollback'}: เปลี่ยน ${out.changed.length} ไฟล์ — ปิดเพื่อให้ NSSM เปิดใหม่`);
      setTimeout(exit, 1000);
    }
  };
  const fail = (res, e) => res.status(e.status || 500).json({ error: e.message });

  router.post('/', express.json({ limit: '60mb' }), (req, res) => {
    try { restartSoon(res, dep.apply(serverDir, req.body && req.body.files, { by: String(req.body && req.body.by || '').slice(0, 60) })); } catch (e) { fail(res, e); }
  });
  router.post('/rollback', (req, res) => {
    try { restartSoon(res, dep.rollbackLast(serverDir)); } catch (e) { fail(res, e); }
  });
  // บังคับเปิดใหม่โดยไม่เปลี่ยนไฟล์ (2026-12-22) — ไฟล์มาทาง OneDrive แล้วแต่ process ยังรันโค้ดเก่า
  // มี deploy รอยืนยัน = ไม่ให้ทำ (การเปิดใหม่จะถูกนับเป็นรอบเปิดไม่ขึ้นของ bootGuard แล้วคืนไฟล์ผิด ๆ)
  router.post('/restart', (req, res) => {
    if (dep.status(serverDir).pending) return res.status(409).json({ error: 'มี deploy รอยืนยันอยู่ — รอสักครู่แล้วลองใหม่' });
    console.log('[deploy] สั่งเปิดใหม่ (ไม่เปลี่ยนไฟล์) — ปิดเพื่อให้ NSSM เปิดใหม่');
    res.json({ restart: true, pid: process.pid });
    setTimeout(exit, 1000);
  });

  return router;
};
