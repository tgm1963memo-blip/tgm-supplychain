const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { syncOnce, reachable } = require('../lib/lineWebhookSync');

const NEW = 'https://new-name.trycloudflare.com';
const deps = (o = {}) => {
  const calls = { set: [] };
  return {
    calls,
    opts: {
      configured: () => true,
      base: () => NEW + '/',
      get: async () => ({ endpoint: 'https://old-name.trycloudflare.com/api/line/webhook', active: true }),
      set: async (u) => { calls.set.push(u); },
      probe: async () => true,
      ...o,
    },
  };
};

test('URL ใน LINE เก่า + ที่อยู่ใหม่ตอบได้ → แก้ใน LINE', async () => {
  const { opts, calls } = deps();
  const r = await syncOnce(opts);
  assert.equal(r.status, 'updated');
  assert.equal(r.from, 'https://old-name.trycloudflare.com/api/line/webhook');
  assert.deepEqual(calls.set, [NEW + '/api/line/webhook']);
});

test('URL ตรงแล้ว → ไม่แก้ ไม่ยิงทดสอบ', async () => {
  let probed = 0;
  const { opts, calls } = deps({ get: async () => ({ endpoint: NEW + '/api/line/webhook' }), probe: async () => { probed++; return true; } });
  assert.equal((await syncOnce(opts)).status, 'ok');
  assert.equal(calls.set.length, 0);
  assert.equal(probed, 0);
});

test('ที่อยู่ใหม่ยังตอบไม่ได้ (DNS ยังไม่พร้อม) → รอ ไม่แก้', async () => {
  const { opts, calls } = deps({ probe: async () => false });
  assert.equal((await syncOnce(opts)).status, 'waiting');
  assert.equal(calls.set.length, 0);
});

test('ไม่ได้ตั้ง LINE / ที่อยู่ไม่ใช่ https → ข้าม', async () => {
  assert.equal((await syncOnce(deps({ configured: () => false }).opts)).status, 'skip');
  assert.equal((await syncOnce(deps({ base: () => 'http://localhost:3001' }).opts)).status, 'skip');
});

test('reachable: 401 = webhook ของเรา · อย่างอื่น/ต่อไม่ได้ = ไม่ผ่าน', async () => {
  const app = express();
  app.post('/ours', (req, res) => res.status(401).end());
  app.post('/other', (req, res) => res.status(200).end());
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal(await reachable(base + '/ours'), true);
    assert.equal(await reachable(base + '/other'), false);
    assert.equal(await reachable('http://127.0.0.1:1/x'), false);
  } finally { srv.close(); }
});
