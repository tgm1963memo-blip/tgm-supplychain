'use strict';

// Worker thread สำหรับ endpoint อ่านอย่างเดียวที่คำนวณหนัก (2026-12-06) — ดู lib/readPool.js
// node:sqlite (DatabaseSync) บล็อก thread ที่เรียกจนกว่า query จะเสร็จ — /api/dashboard/exec และ /api/dashboard_sales_summary
// ใช้ 3–15 วิ ตอนแคชหมด (ทุกรอบ sync 30 นาที) เดิมรันบน thread หลัก ทุกคำขอของทั้ง server จึงต้องรอ (log [stall] ใน service-stdout.log)
// ที่นี่ใช้ connection แยกแบบอ่านอย่างเดียว (WAL: อ่านพร้อม sync worker เขียนได้ ไม่แย่ง lock) · ตรรกะเป็นฟังก์ชันชุดเดียวกับ thread หลัก
const { parentPort } = require('worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { DB_PATH } = require('../db/init');
const { salesSummary } = require('../lib/dashboardSummary');

const db = new DatabaseSync(DB_PATH, { readOnly: true });
db.exec('PRAGMA busy_timeout = 30000');
const exec = require('../routes/dashboardExec')(db);

const handlers = {
  exec: ({ query, user }) => exec.execPayload(query, user),
  summary: ({ query, user }) => salesSummary(db, query, user),
};

parentPort.on('message', ({ id, kind, args }) => {
  try {
    const fn = handlers[kind];
    if (!fn) throw new Error(`readWorker: ไม่รู้จักงาน ${kind}`);
    parentPort.postMessage({ id, ok: true, body: fn(args) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: { message: e.message, status: e.status || 500 } });
  }
});
