const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const st = require('../lib/salesTeams');
const { runMigrations } = require('../db/migrations');

// เลขาฝ่ายขาย (sales_secretary, 2026-12-14): เห็นทั้งทีมร้านค้า (ฝ่ายขายร้านค้า + ธุรกิจค้าส่ง) เหมือนผู้จัดการ
// แต่ไม่มีรหัสขายของตัวเอง → เห็นรหัสของทุกคนในทีม · ไม่เห็นทีมห้าง
test('sales_secretary sees every code in the store team (both departments), not the MT team', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  const U = [
    ['SEC', 'sales_secretary', 'ฝ่ายขายร้านค้า', 'Sales', ''],
    ['ST1', 'sales_officer', 'ฝ่ายขายร้านค้า', 'Sales', '103,17'],
    ['WS1', 'sales_officer', 'ธุรกิจค้าส่ง', 'Sales', '114'],
    ['MT1', 'sales_officer', 'แผนกขายธุรกิจค้าปลีก', 'Sales', '207'],
  ];
  for (const [uid, role, dept, pos, codes] of U) {
    db.prepare('INSERT INTO sc_users(uid,name,role,department,position,slm_codes,pwd_hash) VALUES(?,?,?,?,?,?,?)').run(uid, 'U ' + uid, role, dept, pos, codes || null, 'x');
  }
  const s = st.scopeFor(db, 'SEC');
  assert.equal(s.scope, 'team');
  assert.equal(s.all, false);
  assert.deepEqual([...s.codes].sort(), ['103', '114', '17']);
  assert.ok(!s.codes.includes('207'), 'ไม่เห็นรหัสทีมห้าง');
  db.close();
});
