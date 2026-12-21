'use strict';

// หน้าเว็บที่เปิดค้างไว้จำที่อยู่ tunnel ตอน build — tunnel เปลี่ยน (เครื่องรีสตาร์ท) แล้วจึง "Failed to fetch" จนกว่าจะรีเฟรช
// (เกิดจริง 2026-12-17) → deploy ที่อยู่ล่าสุดเป็นไฟล์ /api-base.json ด้วย แล้วให้หน้าเว็บอ่านไฟล์นี้เมื่อเรียก API ไม่ได้
// และสลับไปที่อยู่ใหม่เอง · โค้ดใน index.html ไม่ต้องแก้: ครอบ fetch เฉพาะ URL ที่ขึ้นต้นด้วยที่อยู่ตอน build
const fs = require('fs');
const path = require('path');

// รันในเบราว์เซอร์ (ฝังด้วย toString) — ห้ามอ้างตัวแปรนอกฟังก์ชัน
function client(built) {
  var current = built, pending = null, raw = window.fetch.bind(window);
  window.TGM_API_BASE = built;
  function refresh() {
    if (!pending) {
      pending = raw('/api-base.json?t=' + Date.now(), { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { if (j && /^https:\/\/[a-z0-9.-]+$/.test(j.base)) current = j.base; })
        .catch(function () {})
        .then(function () { pending = null; });
    }
    return pending;
  }
  window.fetch = function (input, opts) {
    if (typeof input !== 'string' || input.indexOf(built + '/') !== 0) return raw(input, opts);
    var rest = input.slice(built.length), used = current;
    var method = String((opts && opts.method) || 'GET').toUpperCase();
    return raw(used + rest, opts).catch(function (e) {
      if (opts && opts.signal && opts.signal.aborted) throw e;
      return refresh().then(function () {
        // คำสั่งบันทึกไม่ส่งซ้ำเอง (server อาจบันทึกไปแล้วก่อนหลุด) — แจ้ง error ตามเดิม กดอีกครั้งจะไปที่อยู่ใหม่
        if (current === used || (method !== 'GET' && method !== 'HEAD')) throw e;
        return raw(current + rest, opts);
      });
    });
  };
  // รู้ที่อยู่ใหม่ก่อนผู้ใช้กดบันทึก
  function check() { if (!document.hidden) refresh(); }
  document.addEventListener('visibilitychange', check);
  window.addEventListener('online', check);
  setInterval(check, 120000);
}

function apiBaseScript(base) { return `(${client})(${JSON.stringify(base)});`; }
function writeApiBaseFile(outDir, base) { fs.writeFileSync(path.join(outDir, 'api-base.json'), JSON.stringify({ base }) + '\n', 'utf8'); }
module.exports = { apiBaseScript, writeApiBaseFile };
