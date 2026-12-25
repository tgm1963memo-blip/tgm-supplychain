const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { buildApp } = require('../app');
const { createSession } = require('../middleware/auth');
const { runMigrations } = require('../db/migrations');

// ตำแหน่งและสิทธิ์ (2026-12-25): ตั้ง Role + หน้า + ยอดขายที่ตำแหน่งที่เดียว · ไม่กดบันทึก = ไม่มีใครเปลี่ยน
const STORE = 'ฝ่ายขายร้านค้า';
async function setup(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db); runMigrations(db);
  const tokens = {};
  for (const [uid, role, dept, pos, codes, on] of [
    ['SUP', 'superadmin', 'ผู้บริหาร', 'ผู้บริหาร'], ['ADM', 'admin', 'พัฒนาระบบ', 'IT'],
    ['S1', 'sales_officer', STORE, 'Sales', '103'], ['S2', 'sales_officer', STORE, 'Sales', '17'], ['S3', 'sales', STORE, 'Sales', '18', 0],
    ['SX', 'superadmin', STORE, 'Sales', ''], ['SEC', 'sales_officer', STORE, 'เลขา', ''], ['ACC', 'viewer', 'บัญชี', null, ''],
  ]) {
    db.prepare('INSERT INTO sc_users(uid,name,role,department,position,slm_codes,is_active,pwd_hash) VALUES(?,?,?,?,?,?,?,?)').run(uid, 'U ' + uid, role, dept, pos, codes || null, on ?? 1, 'x');
    tokens[uid] = createSession(db, uid).token;
  }
  const inv = db.prepare("INSERT INTO invoice_sales_monthly(company,ym,cust_code,slm_code,amount,invoice_count) VALUES('TSS','2026-11',?,?,?,1)");
  for (const [slm, amt] of [['103', 10], ['17', 100], ['207', 10000]]) inv.run('C' + slm, slm, amt);
  const server = buildApp(db).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (route, method = 'GET', body, uid = 'SUP') => {
    const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${tokens[uid]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  const ok = async (...a) => { const r = await call(...a); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  const put = (item, uid) => call('/positions', 'PUT', { items: [].concat(item) }, uid);
  const pos = async key => (await ok('/positions')).positions.find(p => p.key === key);
  const role = uid => db.prepare('SELECT role FROM sc_users WHERE uid=?').get(uid).role;
  const sum = async uid => (await ok('/invoice_sales_monthly', 'GET', undefined, uid)).reduce((a, r) => a + r.amount, 0);
  return { db, call, ok, put, pos, role, sum };
}

test('role is saved once at the position and applied to everyone except super admins', async t => {
  const { put, pos, role, db } = await setup(t);
  const p = await pos(`${STORE}|Sales`);
  assert.equal(p.mixed, true); assert.equal(p.role, null); assert.equal(p.people.length, 4);
  assert.equal((await pos('บัญชี|Unassigned position')).role, 'viewer');
  assert.equal((await put({ department: STORE, position: 'Sales', role: 'sales_worker', seen: ['S1'] })).status, 409, 'รายชื่อไม่ตรงต้องไม่บันทึก');
  assert.equal(role('S1'), 'sales_officer');
  const r = await put({ department: STORE, position: 'Sales', role: 'sales_worker', pages: ['dash', 'mysales'], seen: ['S1', 'S2', 'S3'] });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.users_changed, 3);
  assert.deepEqual(['S1', 'S2', 'S3', 'SX', 'SEC'].map(role), ['sales_worker', 'sales_worker', 'sales_worker', 'superadmin', 'sales_officer']);
  const a = await pos(`${STORE}|Sales`);
  assert.equal(a.role, 'sales_worker'); assert.equal(a.mixed, false); assert.deepEqual(a.pages, ['dash', 'mysales']);
  const log = JSON.parse(db.prepare("SELECT detail FROM audit_log WHERE action='SAVE_POSITION'").get().detail);
  assert.deepEqual(log.users.find(u => u.uid === 'S3'), { uid: 'S3', from: 'sales', to: 'sales_worker' });
});

test('a batch is all or nothing and bad input is rejected', async t => {
  const { put, role, pos } = await setup(t);
  const good = { department: STORE, position: 'เลขา', role: 'sales_secretary', seen: ['SEC'] };
  assert.equal((await put([good, { department: 'ไม่มี', position: 'x', pages: ['dash'] }])).status, 409);
  assert.equal(role('SEC'), 'sales_officer');
  assert.equal((await put([good, { ...good }])).status, 400);
  for (const bad of [{ role: 'superadmin' }, { role: 'nope' }, { pages: [] }, { pages: ['<x>'] }, { scope: 'members' }]) assert.equal((await put({ department: STORE, position: 'เลขา', seen: [], ...bad })).status, 400, JSON.stringify(bad));
  assert.equal((await put(good, 'ADM')).status, 403); assert.equal((await put(good, 'S1')).status, 403);
  assert.equal((await put(good)).status, 200);
  assert.equal((await pos(`${STORE}|เลขา`)).pages, null, 'ไม่ได้ส่งหน้า = ยังใช้ค่าตาม Role');
});

test('empty positions can be created and deleted, occupied ones cannot', async t => {
  const { put, pos, call } = await setup(t);
  const n = { department: STORE, position: 'เซลล์อาวุโส', role: 'sales_officer', pages: ['dash'], create: true, seen: [] };
  assert.equal((await put(n)).status, 200); assert.equal((await put(n)).status, 409);
  assert.equal((await put({ ...n, position: 'Sales' })).status, 409);
  assert.equal((await pos(`${STORE}|เซลล์อาวุโส`)).role, 'sales_officer');
  const del = k => call('/positions?key=' + encodeURIComponent(k), 'DELETE');
  assert.equal((await del(`${STORE}|Sales`)).status, 409);
  assert.equal((await del(`${STORE}|เซลล์อาวุโส`)).status, 200);
  assert.equal(await pos(`${STORE}|เซลล์อาวุโส`), undefined);
});

test('position sales scope is staged, then applies, person setting wins, rollback restores', async t => {
  const { put, ok, sum, pos } = await setup(t);
  assert.equal((await put({ department: STORE, position: 'Sales', scope: 'dept' })).status, 200);
  assert.equal((await put({ department: 'บัญชี', position: '', scope: 'self' })).status, 200);
  assert.equal(await sum('S1'), 10); assert.equal(await sum('ACC'), 10110);
  assert.equal((await pos(`${STORE}|Sales`)).scope, 'dept');
  await ok('/sales_teams/access/user/S2', 'PUT', { scope: { scope: 'self' } });
  const rv = await ok('/sales_teams/access/review');
  assert.equal(rv.rows.find(r => r.uid === 'S1').kind, 'more');
  await ok('/sales_teams/access/activate', 'POST', { token: rv.token });
  assert.equal(await sum('S1'), 110); assert.equal(await sum('S2'), 100); assert.equal(await sum('ACC'), 0);
  assert.equal((await put({ department: STORE, position: 'Sales', scope: null })).status, 200);
  assert.equal(await sum('S1'), 10, 'ล้างค่า = กลับไปตาม role');
  await ok('/sales_teams/access/rollback', 'POST', {});
  assert.equal(await sum('ACC'), 10110);
});
