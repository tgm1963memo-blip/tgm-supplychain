const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { buildApp } = require('../app');
const { createSession } = require('../middleware/auth');
const { runMigrations } = require('../db/migrations');

// ใครเห็นยอดของใคร (2026-12-25): ตั้งรายคน → ค่าของแผนก → ตามตำแหน่ง · ยอดตามคนที่เลือก · เตรียมค่า/ตรวจผล/เปิดใช้/ย้อนกลับ
async function setup(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  const tokens = {};
  const U = [
    ['ADM', 'admin', 'พัฒนาระบบ', '', ''],
    ['ACC', 'viewer', 'บัญชี', '', ''],
    ['EXE', 'manager', 'ผู้บริหาร', '', ''],
    ['M1', 'sales_manager', 'ฝ่ายขายร้านค้า', 'Senior Sales Manager', '500,103'], // 103 = รหัสลูกน้องที่เคยติ๊กซ้ำ
    ['M2', 'sales_manager', 'แผนกขายธุรกิจค้าปลีก', 'Senior Sales Manager', '202,103'],
    ['S1', 'sales_officer', 'ฝ่ายขายร้านค้า', 'Sales', '103'],
    ['S2', 'sales_officer', 'ฝ่ายขายร้านค้า', 'Sales', '17'],
    ['R1', 'sales_officer', 'แผนกขายธุรกิจค้าปลีก', 'Sales', '207'],
    ['N1', 'sales_officer', 'ธุรกิจค้าส่ง', 'Sales', ''],
  ];
  for (const [uid, role, dept, pos, codes] of U) {
    db.prepare('INSERT INTO sc_users(uid,name,role,department,position,slm_codes,pwd_hash) VALUES(?,?,?,?,?,?,?)').run(uid, 'U ' + uid, role, dept, pos, codes || null, 'x');
    tokens[uid] = createSession(db, uid).token;
  }
  const inv = db.prepare("INSERT INTO invoice_sales_monthly(company,ym,cust_code,slm_code,amount,invoice_count) VALUES('TSS','2026-11',?,?,?,1)");
  for (const [slm, amt] of [['500', 1], ['103', 10], ['17', 100], ['202', 1000], ['207', 10000]]) inv.run('C' + slm, slm, amt);
  const server = buildApp(db).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (route, method = 'GET', body, uid = 'ADM') => {
    const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${tokens[uid]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  const ok = async (...a) => { const r = await call(...a); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  const sum = async uid => (await ok('/invoice_sales_monthly', 'GET', undefined, uid)).reduce((a, r) => a + r.amount, 0);
  const setUser = (uid, scope) => ok('/sales_teams/access/user/' + uid, 'PUT', { scope });
  const setDept = (department, scope) => ok('/sales_teams/access/dept', 'PUT', { department, scope: scope && { scope } });
  const activate = async () => ok('/sales_teams/access/activate', 'POST', { token: (await ok('/sales_teams/access/review')).token });
  const codes = uid => db.prepare('SELECT slm_codes FROM sc_users WHERE uid=?').get(uid).slm_codes;
  return { db, call, ok, sum, setUser, setDept, activate, codes };
}
const ALL = 11111;

test('staged settings change nothing until activation', async t => {
  const { ok, sum, setUser, setDept, call } = await setup(t);
  const before = {}; for (const u of ['ACC', 'EXE', 'M1', 'M2', 'S1']) before[u] = await sum(u);
  assert.deepEqual(before, { ACC: ALL, EXE: ALL, M1: 11, M2: 1010, S1: 10 });
  await setUser('M1', { scope: 'members', members: ['S1', 'S2'] });
  await setUser('EXE', { scope: 'members', teams: ['store'] }).catch(() => {});
  await setDept('บัญชี', 'self');
  for (const u of Object.keys(before)) assert.equal(await sum(u), before[u], u);
  const ov = await ok('/sales_teams/access');
  assert.equal(ov.active, false);
  assert.deepEqual(ov.users.find(u => u.uid === 'M1').result.codes.sort(), ['103', '17', '500']);
  assert.equal((await call('/sales_teams/me', 'GET', undefined, 'M1')).data.scope, 'members');
});

test('after activation sales follow the chosen people, without leaking other managers codes', async t => {
  const { ok, sum, setUser, setDept, activate, codes, db } = await setup(t);
  await setDept('บัญชี', 'all');
  await setUser('M1', { scope: 'members', members: ['S1', 'S2'] });
  await setUser('S2', { scope: 'members', members: ['M2'] });
  const rv = await ok('/sales_teams/access/review');
  const m1 = rv.rows.find(r => r.uid === 'M1');
  assert.equal(m1.kind, 'more'); assert.deepEqual(m1.added, ['17']);
  await activate();
  assert.equal(await sum('ACC'), ALL);
  assert.equal((await ok('/sales_teams/me', 'GET', undefined, 'ACC')).all, true);
  assert.equal(await sum('M1'), 111);
  assert.equal(await sum('S2'), 1100, 'ของตัวเอง + M2 (202) แต่ไม่ได้ 103 ที่ M2 แค่ติ๊กไว้');
  assert.equal(codes('M1'), '500', 'รหัสลูกน้องที่ติ๊กซ้ำถูกเอาออก');
  assert.equal(codes('M2'), '202,103', '103 ไม่ใช่ของลูกน้องที่เลือก คงไว้');
  await setUser('M1', { scope: 'members', members: ['S2'] });
  assert.equal(await sum('M1'), 101, 'ถอดลูกน้องแล้วยอดหาย');
  db.prepare("UPDATE sc_users SET slm_codes='17,18' WHERE uid='S2'").run();
  db.prepare("INSERT INTO invoice_sales_monthly(company,ym,cust_code,slm_code,amount,invoice_count) VALUES('TSS','2026-11','C18','18',5,1)").run();
  require('../lib/customerScope').clearScopeCache();
  assert.equal(await sum('M1'), 106, 'เพิ่มรหัสให้ลูกน้องแล้วตามมาเอง');
});

test('limits on people outside sales are enforced by the API; person setting beats department', async t => {
  const { sum, setUser, setDept, activate } = await setup(t);
  await setUser('EXE', { scope: 'members', members: ['S1'] });
  await activate();
  assert.equal(await sum('EXE'), 10);
  await setUser('EXE', { scope: 'members', depts: ['ฝ่ายขายร้านค้า'] });
  assert.equal(await sum('EXE'), 111);
  assert.equal(await sum('ACC'), ALL, 'ไม่ได้ตั้ง = เห็นทั้งหมดตามเดิม');
  await setDept('บัญชี', 'self');
  assert.equal(await sum('ACC'), 0);
  await setUser('ACC', { scope: 'all' });
  assert.equal(await sum('ACC'), ALL);
  await setUser('ACC', null);
  assert.equal(await sum('ACC'), 0, 'กลับไปใช้ค่าของแผนก');
});

test('activation is rejected on a stale review and can be rolled back exactly', async t => {
  const { ok, call, sum, setUser, activate, codes, db } = await setup(t);
  await setUser('M1', { scope: 'members', members: ['S1', 'S2'] });
  const { token } = await ok('/sales_teams/access/review');
  db.prepare("UPDATE sc_users SET slm_codes='17,18' WHERE uid='S2'").run();
  assert.equal((await call('/sales_teams/access/activate', 'POST', { token })).status, 409);
  assert.equal(codes('M1'), '500,103');
  db.prepare("UPDATE sc_users SET slm_codes='17' WHERE uid='S2'").run();
  await activate();
  assert.equal((await call('/sales_teams/access/activate', 'POST', { token })).status, 409);
  await ok('/sales_teams/access/rollback', 'POST', {});
  assert.equal(codes('M1'), '500,103');
  assert.equal(await sum('M1'), 11);
  assert.equal((await ok('/sales_teams/access')).users.find(u => u.uid === 'M1').set.scope, 'members', 'ค่าที่ตั้งไว้ยังอยู่เป็นค่าเตรียม');
  assert.ok(db.prepare("SELECT count(*) n FROM audit_log WHERE action LIKE 'SALES_ACCESS_%'").get().n >= 3);
});

test('admin only, preview does not save, old page saves keep the new fields', async t => {
  const { ok, call, sum, setUser, setDept, activate, codes } = await setup(t);
  for (const [r, m, b] of [['', 'GET'], ['/review', 'GET'], ['/preview', 'POST', {}], ['/user/M1', 'PUT', {}], ['/dept', 'PUT', {}], ['/activate', 'POST', {}], ['/rollback', 'POST', {}]])
    assert.equal((await call('/sales_teams/access' + r, m, b, 'EXE')).status, 403, r);
  const pv = await ok('/sales_teams/access/preview', 'POST', { uid: 'M1', scope: { scope: 'members', members: ['S2', 'N1'] } });
  assert.deepEqual(pv.codes.sort(), ['103', '17', '500']);
  assert.deepEqual(pv.extra, ['103']); assert.deepEqual(pv.no_code, ['U N1']);
  assert.equal((await ok('/sales_teams/access')).users.find(u => u.uid === 'M1').set, null);
  assert.equal((await call('/sales_teams/access/user/M1', 'PUT', { scope: { scope: 'members', members: ['NOPE'] } })).status, 400);
  await setDept('บัญชี', 'self'); await setUser('M1', { scope: 'members', members: ['S2'] });
  await activate();
  const old = await ok('/sales_teams');
  await ok('/sales_teams', 'PUT', { teams: old.teams, scopes: {}, slm_codes: { S2: '17,BP-5' } });
  assert.equal(await sum('ACC'), 0); assert.equal(await sum('M1'), 111); assert.equal(codes('S2'), '17');
});
