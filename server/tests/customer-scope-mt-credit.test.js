const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { buildApp } = require('../app');
const { createSession } = require('../middleware/auth');
const { runMigrations } = require('../db/migrations');
const { parseCodeMap } = require('../lib/promoNumber');

// แถวไฟล์ MT ที่มีชื่อเซลล์หลายคน (2026-12-08, ผู้ใช้เลือกข้อ ข.): ยอดนับให้เซลล์คนแรกคนเดียว — คนอื่นยังเห็นลูกค้า (ทำใบเคาะได้)
// แต่ยอดขายของรหัสอื่นไม่นับให้ · ยอดที่ออกในรหัสของตัวเองยังนับตามเดิม
test('MT row with several salespeople credits sales to the first one only', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  const RETAIL = 'แผนกขายธุรกิจค้าปลีก';
  const tokens = {};
  for (const [uid, name, role, codes] of [
    ['T', 'คุณสุภาภรณ์ (คุณต่าย)', 'sales_officer', '214'],
    ['C', 'คุณปิยพร (คุณครีม)', 'sales_officer', '213'],
    ['ADM', 'Admin', 'admin', ''],
  ]) {
    db.prepare('INSERT INTO sc_users(uid,name,role,department,slm_codes,pwd_hash) VALUES(?,?,?,?,?,?)').run(uid, name, role, role === 'admin' ? 'IT' : RETAIL, codes || null, 'x');
    tokens[uid] = createSession(db, uid).token;
  }
  const { rules } = parseCodeMap([
    { row: 1, A: 'บิ๊กซี', B: 'BC', F: 'ตู้สด', H: '30-MA-0004 - 30-MA-0132', L: '1BCA0000', M: 'BCA0000', N: 'ต่าย, ครีม', O: '' },
  ]);
  assert.deepEqual(rules[0].sales, ['ต่าย', 'ครีม']);
  db.prepare("INSERT INTO approval_workflow_templates(entity_type,levels_json,updated_at) VALUES('promo_code_map',?,'2026-12-08')").run(JSON.stringify({ rules, skipped: [] }));
  // 30-MA-0010: ใบออกในรหัสบริษัท 201 (100) + รหัสครีม 213 (40)
  db.prepare("INSERT INTO customers(code,name,slm_id,is_active) VALUES('30-MA-0010','บิ๊กซี สาขา','201',1)").run();
  db.prepare("INSERT INTO invoice_sales_monthly(company,ym,cust_code,slm_code,amount,invoice_count) VALUES('TSS','2026-01','30-MA-0010','201',100,1),('TSS','2026-01','30-MA-0010','213',40,1)").run();

  const server = buildApp(db).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (route, method = 'GET', body, uid = 'ADM') => {
    const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${tokens[uid]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  assert.equal((await call('/sales_teams/mt', 'PUT', { map: { 'sales:ต่าย': 'T', 'sales:ครีม': 'C' } })).status, 200);

  const sum = async uid => (await call('/invoice_sales_monthly', 'GET', undefined, uid)).data.reduce((a, r) => a + r.amount, 0);
  assert.equal(await sum('T'), 140, 'คนแรกของแถว = ยอดทั้งลูกค้า');
  assert.equal(await sum('C'), 40, 'คนที่ 2 = เฉพาะยอดในรหัสตัวเอง');
  const custs = uid => call('/customers', 'GET', undefined, uid).then(r => r.data.map(x => x.code));
  assert.deepEqual(await custs('C'), ['30-MA-0010'], 'คนที่ 2 ยังเห็นลูกค้า');
  const me = (await call('/sales_teams/me', 'GET', undefined, 'C')).data;
  assert.equal(me.mt_chains[0].credit, false);
  assert.equal((await call('/sales_teams/me', 'GET', undefined, 'T')).data.mt_chains[0].credit, true);
});
