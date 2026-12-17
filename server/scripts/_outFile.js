'use strict';

// สคริปต์ตรวจยอด: ถ้าอาร์กิวเมนต์ตัวสุดท้ายลงท้าย .txt → เขียนผลลงไฟล์นั้นเอง (UTF-8 มี BOM ให้ Notepad อ่านไทยถูก)
// แทนการ | Out-File / > ของ PowerShell 5.1 ซึ่งถอดรหัสผลจาก node ด้วย code page เครื่อง ภาษาไทยจึงเพี้ยน (2026-12-17)
// คืน argv ที่ตัดชื่อไฟล์ออกแล้ว
const fs = require('fs');

function useOutFile(argv) {
  const last = argv[argv.length - 1];
  if (!last || !/\.txt$/i.test(last)) return argv;
  fs.writeFileSync(last, '﻿');
  const write = (...a) => fs.appendFileSync(last, a.map((x) => (typeof x === 'string' ? x : require('util').inspect(x))).join(' ') + '\n');
  console.log = write;
  console.error = write;
  // error ที่หลุดจาก stream (เช่น exceljs เปิดไฟล์ไม่ได้) ไม่ผ่าน console.error → เขียนลงไฟล์ด้วย ไม่อย่างนั้นผลจบเงียบ ๆ
  process.on('uncaughtException', (e) => { write('ERROR:', e && e.stack || e); process.exit(1); });
  process.on('unhandledRejection', (e) => { write('ERROR:', e && e.stack || e); process.exit(1); });
  process.on('exit', (code) => process.stdout.write(`เขียนผลแล้ว: ${last}${code ? ` (จบด้วย error ${code} — ดูท้ายไฟล์)` : ''}\n`));
  return argv.slice(0, -1);
}

module.exports = { useOutFile };
