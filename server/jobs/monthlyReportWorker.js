'use strict';

// สร้าง Excel สิ้นเดือนใน thread แยก (2026-12-16) — ใช้ราว 5 วิ ถ้าทำบน thread หลักทุกคำขอของ server ต้องรอ
// เปิดฐานข้อมูลแบบอ่านอย่างเดียว ทำงานเดียวแล้วจบ (เรียกเดือนละไม่กี่ครั้ง ไม่ต้องเปิดค้างไว้แบบ readWorker.js)
const { parentPort, workerData } = require('worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { DB_PATH } = require('../db/init');
const { writeMonthlyBooks } = require('../lib/monthlySalesWorkbook');

(async () => {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 30000');
  try { parentPort.postMessage(await writeMonthlyBooks(db, workerData.ym, workerData)); } finally { db.close(); }
})();
