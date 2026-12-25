const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { runMigrations } = require('../db/migrations');
const line = require('../lib/lineMessaging');
const { webhookRouter } = require('../routes/lineReport');

process.env.LINE_CHANNEL_SECRET = 'test-secret';
let nameCalls = 0;
line.groupName = async (id) => { nameCalls++; return `ชื่อ ${id}`; };

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  return db;
}

async function withServer(db, fn) {
  const app = express();
  app.use('/api/line/webhook', webhookRouter(db));
  const srv = app.listen(0);
  const url = `http://127.0.0.1:${srv.address().port}/api/line/webhook`;
  try { await fn(url); } finally { srv.close(); }
}

async function post(url, events) {
  const body = JSON.stringify({ events });
  const sig = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET).update(body).digest('base64');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': sig }, body });
  await new Promise((ok) => setTimeout(ok, 50)); // events ถูกประมวลผลหลังตอบ LINE
  return r.status;
}

const msg = (groupId) => ({ type: 'message', source: { type: 'group', groupId, userId: 'U1' }, message: { type: 'text', text: 'สวัสดี' } });

test('ข้อความในกลุ่มที่ยังไม่อยู่ในระบบ → บันทึกกลุ่ม (ยังไม่เปิดส่ง)', async () => {
  const db = freshDb();
  await withServer(db, async (url) => {
    assert.equal(await post(url, [msg('Cnew')]), 200);
    const row = db.prepare('SELECT * FROM line_targets WHERE target_id = ?').get('Cnew');
    assert.equal(row.kind, 'group');
    assert.equal(row.name, 'ชื่อ Cnew');
    assert.equal(row.active, 0);
  });
});

test('ข้อความในกลุ่มที่มีอยู่แล้ว → ไม่แตะการตั้งค่า และไม่เรียก LINE API ซ้ำ', async () => {
  const db = freshDb();
  db.prepare("INSERT INTO line_targets (target_id, kind, name, active, daily_active) VALUES ('Cold', 'group', 'ชื่อเดิม', 1, 1)").run();
  nameCalls = 0;
  await withServer(db, async (url) => {
    await post(url, [msg('Cold'), msg('Cold')]);
    const row = db.prepare('SELECT * FROM line_targets WHERE target_id = ?').get('Cold');
    assert.equal(row.name, 'ชื่อเดิม');
    assert.equal(row.active, 1);
    assert.equal(row.daily_active, 1);
    assert.equal(nameCalls, 0);
  });
});

test('กลุ่มที่เคยออกแล้วมีข้อความเข้ามา (พลาด join รอบใหม่) → ล้าง left_at', async () => {
  const db = freshDb();
  await withServer(db, async (url) => {
    await post(url, [{ type: 'join', source: { type: 'group', groupId: 'Cback' } }]);
    await post(url, [{ type: 'leave', source: { type: 'group', groupId: 'Cback' } }]);
    assert.ok(db.prepare("SELECT left_at FROM line_targets WHERE target_id = 'Cback'").get().left_at);
    await post(url, [msg('Cback')]);
    const row = db.prepare("SELECT left_at, active FROM line_targets WHERE target_id = 'Cback'").get();
    assert.equal(row.left_at, null);
    assert.equal(row.active, 0);
  });
});

test('ลายเซ็นผิด → 401 ไม่บันทึก', async () => {
  const db = freshDb();
  await withServer(db, async (url) => {
    const r = await fetch(url, { method: 'POST', headers: { 'x-line-signature': 'bad' }, body: JSON.stringify({ events: [msg('Cx')] }) });
    assert.equal(r.status, 401);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM line_targets').get().n, 0);
  });
});
