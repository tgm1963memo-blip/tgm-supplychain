const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { runMigrations } = require('../db/migrations');
const { recordCustomerOwners, loadOwnerHistory, ownerAt, historySignature } = require('../lib/custOwnerHistory');

// 2026-12-11: ใบไม่มีรหัส Sales นับให้เจ้าของลูกค้า ณ วันที่ออกใบ — เปลี่ยนเจ้าของในฐานลูกค้าแล้วใบเก่าไม่ย้ายตาม
function memDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  return db;
}

test('history: first sighting = since forever, later changes dated, unchanged = no row', () => {
  const db = memDb();
  db.prepare("INSERT INTO customers(code,name,slm_id) VALUES ('C1','a','105'),('C2','b',NULL)").run();
  assert.equal(recordCustomerOwners(db, '2026-12-01'), 2);
  assert.equal(recordCustomerOwners(db, '2026-12-02'), 0, 'ไม่เปลี่ยน = ไม่เพิ่มแถว');
  db.prepare("UPDATE customers SET slm_id='106' WHERE code='C1'").run();
  db.prepare("UPDATE customers SET slm_id='112' WHERE code='C2'").run();
  const sig = historySignature(db);
  assert.equal(recordCustomerOwners(db, '2026-12-10'), 2);
  assert.notEqual(historySignature(db), sig, 'ลายเซ็นเปลี่ยน → sales_lines สร้างใหม่');
  db.prepare("UPDATE customers SET slm_id='107' WHERE code='C1'").run();
  recordCustomerOwners(db, '2026-12-10'); // เปลี่ยนซ้ำวันเดียวกัน = ค่าสุดท้ายของวัน

  const h = loadOwnerHistory(db);
  assert.equal(ownerAt(h, 'C1', '2024-05-01'), '105', 'ใบก่อนเปลี่ยน = เจ้าของเดิม');
  assert.equal(ownerAt(h, 'C1', '2026-12-09'), '105');
  assert.equal(ownerAt(h, 'c1', '2026-12-10'), '107', 'ตั้งแต่วันที่เปลี่ยน = เจ้าของใหม่ (ไม่สนตัวพิมพ์)');
  assert.equal(ownerAt(h, 'C2', '2026-11-30'), '', 'ช่วงที่ไม่ผูกใคร = ว่าง ไม่ใช่เจ้าของปัจจุบัน');
  assert.equal(ownerAt(h, 'C2', '2026-12-11'), '112');
  assert.equal(ownerAt(h, 'NOPE', '2026-12-11'), '');
});

test('v_invoice_heads: blank slm uses owner at doc date; real slm and override still win', () => {
  const db = memDb();
  db.prepare("INSERT INTO customers(code,name,slm_id) VALUES ('C1','a','105'),('C3','c','105')").run();
  recordCustomerOwners(db, '2026-01-01');
  db.prepare("UPDATE customers SET slm_id='106' WHERE code IN ('C1','C3')").run();
  recordCustomerOwners(db, '2026-12-10');
  db.prepare("INSERT INTO sales_slm_override(cust_code,slm_code) VALUES ('C3','207')").run();
  const ins = db.prepare('INSERT INTO invoice_heads(doc_num,doc_date,cust_code,slm_code,total,rectyp) VALUES (?,?,?,?,?,?)');
  ins.run('A1', '2026-11-01', 'C1', null, 1, '3');     // ก่อนเปลี่ยน ไม่มีรหัส → 105
  ins.run('A2', '2026-12-10', 'C1', '(none)', 1, '3'); // หลังเปลี่ยน → 106
  ins.run('A3', '2026-11-01', 'C1', '112', 1, '3');    // มีรหัสในใบ → ตามใบ
  ins.run('A4', '2026-11-01', 'C3', null, 1, '3');     // กำหนดเจ้าของรายลูกค้า → 207
  const got = Object.fromEntries(db.prepare('SELECT doc_num, slm_code FROM v_invoice_heads').all().map(r => [r.doc_num, r.slm_code]));
  assert.deepEqual(got, { A1: '105', A2: '106', A3: '112', A4: '207' });
});
