'use strict';

// กลุ่ม worker thread สำหรับงานอ่านที่หนัก (2026-12-06) — ตัวงานอยู่ใน jobs/readWorker.js
// run(kind, args) → Promise ของผลลัพธ์ · ส่งงานให้ worker ที่คิวสั้นที่สุด · worker ตาย = งานที่ค้างอยู่ reject แล้วเปิดตัวใหม่
// ระหว่างรอ thread หลักว่าง ตอบคำขออื่น (login, หน้าอื่น) ได้ตามปกติ
const path = require('path');
const { Worker } = require('worker_threads');

const WORKER_FILE = path.join(__dirname, '..', 'jobs', 'readWorker.js');
const TIMEOUT_MS = 3 * 60 * 1000;

function createReadPool({ size = 2 } = {}) {
  let seq = 0;
  let closed = false;
  const slots = [];

  function spawn(i) {
    const w = new Worker(WORKER_FILE);
    const slot = { w, pending: new Map() };
    w.on('message', ({ id, ok, body, error }) => {
      const p = slot.pending.get(id);
      if (!p) return;
      slot.pending.delete(id);
      clearTimeout(p.timer);
      if (ok) p.resolve(body);
      else p.reject(Object.assign(new Error(error.message), { status: error.status }));
    });
    const fail = (why) => {
      for (const p of slot.pending.values()) { clearTimeout(p.timer); p.reject(new Error(why)); }
      slot.pending.clear();
      if (!closed && slots[i] === slot) { console.error(`[readPool] worker ${i} ${why} — เปิดใหม่`); slots[i] = spawn(i); }
    };
    w.on('error', (e) => fail(`ล้ม: ${e.message}`));
    w.on('exit', (code) => fail(`ปิดไป (exit ${code})`));
    return slot;
  }
  for (let i = 0; i < size; i++) slots.push(spawn(i));

  function run(kind, args) {
    if (closed) return Promise.reject(new Error('readPool ปิดแล้ว'));
    const slot = slots.reduce((a, b) => (b.pending.size < a.pending.size ? b : a));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      // งานค้างนานผิดปกติ (query วน/ฐานข้อมูลถูกล็อก) — ปิด worker ทิ้ง ให้ exit handler reject งานในคิวแล้วเปิดตัวใหม่
      const timer = setTimeout(() => { console.error(`[readPool] ${kind} เกิน ${TIMEOUT_MS / 1000} วิ`); slot.w.terminate(); }, TIMEOUT_MS);
      slot.pending.set(id, { resolve, reject, timer });
      slot.w.postMessage({ id, kind, args });
    });
  }

  function close() {
    closed = true;
    return Promise.all(slots.map((s) => s.w.terminate()));
  }

  return { run, close };
}

module.exports = { createReadPool };
