'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const dep = require('../lib/serverDeploy');

function tmpServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-'));
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, 'lib', 'a.js'), 'module.exports = "old";\n');
  delete process.env.DEPLOY_DIR;
  return dir;
}
const f = (p, s) => ({ path: p, b64: Buffer.from(s).toString('base64') });

test('isDeployable: เฉพาะโค้ดใน server · ห้าม path หลุด/ไฟล์ลับ/ไฟล์ตัว deploy เอง', () => {
  for (const ok of ['app.js', 'lib/a.js', 'routes/x.js', 'db/migrations.js', 'db/data/x.json', 'db/schema.sql', 'tests/t.test.js']) assert.ok(dep.isDeployable(ok), ok);
  for (const bad of ['server.js', 'lib/serverDeploy.js', 'routes/serverDeploy.js', '.env', 'lib/.env', 'package.json', 'db/tgm.db',
    '../x.js', 'lib/../../x.js', '/etc/x.js', 'C:/x.js', 'lib\\a.js', 'node_modules/a/index.js', 'auto-restart-watcher.ps1', 'lib/a.ps1', 'other/a.js', 'lib/.hidden/a.js']) {
    assert.equal(dep.isDeployable(bad), false, bad);
  }
});

test('apply: syntax ผิด = ไม่แตะไฟล์ · ถูก = สำรอง + เขียน + pending', () => {
  const dir = tmpServer();
  assert.throws(() => dep.apply(dir, [f('lib/a.js', 'module.exports = (;')]), /syntax/);
  assert.throws(() => dep.apply(dir, [f('db/data/x.json', '{bad')]), /JSON/);
  assert.throws(() => dep.apply(dir, [f('.env', 'X=1')]), /deploy ไม่ได้/);
  assert.equal(fs.readFileSync(path.join(dir, 'lib', 'a.js'), 'utf8'), 'module.exports = "old";\n');

  const out = dep.apply(dir, [f('lib/a.js', 'module.exports = "new";\n'), f('lib/b.js', 'module.exports = 2;\n'), f('app.js', 'module.exports = 1;\n')]);
  assert.deepEqual(out.replaced, ['lib/a.js']); // app.js เหมือนเดิม ไม่นับ
  assert.deepEqual(out.added, ['lib/b.js']);
  assert.equal(fs.readFileSync(path.join(dir, 'lib', 'a.js'), 'utf8'), 'module.exports = "new";\n');
  assert.equal(dep.status(dir).pending.id, out.id);
  assert.throws(() => dep.apply(dir, [f('lib/a.js', '1;')]), /รอยืนยัน/); // ซ้อนกันไม่ได้

  // เปิดไม่ขึ้นครบ 2 รอบ → รอบที่ 3 คืนไฟล์เดิม
  dep.bootGuard(dir); process.removeAllListeners('uncaughtException');
  dep.bootGuard(dir); process.removeAllListeners('uncaughtException');
  dep.bootGuard(dir);
  assert.equal(fs.readFileSync(path.join(dir, 'lib', 'a.js'), 'utf8'), 'module.exports = "old";\n');
  assert.equal(fs.existsSync(path.join(dir, 'lib', 'b.js')), false);
  const s = dep.status(dir);
  assert.equal(s.pending, null);
  assert.equal(s.result.status, 'rolled_back');
  assert.equal(dep.apply(dir, [f('lib/a.js', 'module.exports = "old";\n')]).restart, false); // ตรงกับของเดิม = ไม่ต้องเปิดใหม่
});

test('route: ไม่ตั้ง token = 404 · token ผิด = 401 · ถูก = ได้ manifest และ deploy แล้วสั่งเปิดใหม่', async () => {
  const dir = tmpServer();
  let token = '';
  let exited = 0;
  const app = express();
  app.use('/api/_deploy', require('../routes/serverDeploy')({ serverDir: dir, exit: () => { exited++; }, tokenEnv: () => token }));
  const srv = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/_deploy`;
  const go = (url, t, body) => fetch(base + url, { method: body ? 'POST' : 'GET', headers: { 'x-deploy-token': t, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  try {
    assert.equal((await go('/manifest', 'x')).status, 404);
    token = 'k'.repeat(40);
    assert.equal((await go('/manifest', 'wrong')).status, 401);
    const m = await (await go('/manifest', token)).json();
    assert.deepEqual(Object.keys(m.files), ['app.js', 'lib/a.js']);
    assert.equal(m.files['lib/a.js'].sha, dep.sha256(Buffer.from('module.exports = "old";\n')));
    const r = await (await go('/', token, { files: [f('lib/a.js', 'module.exports = "v2";\n')] })).json();
    assert.equal(r.restart, true);
    await new Promise((res) => setTimeout(res, 1200));
    assert.equal(exited, 1);
    assert.equal((await go('/', token, { files: [f('server.js', '1;')] })).status, 409); // ยังรอยืนยัน
  } finally { srv.close(); }
});

test('route /restart: เปิดใหม่โดยไม่แตะไฟล์ · มี deploy รอยืนยัน = 409', async () => {
  const dir = tmpServer();
  const token = 'k'.repeat(40);
  let exited = 0;
  const app = express();
  app.use('/api/_deploy', require('../routes/serverDeploy')({ serverDir: dir, exit: () => { exited++; }, tokenEnv: () => token }));
  const srv = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/_deploy`;
  const post = (url, t, body) => fetch(base + url, { method: 'POST', headers: { 'x-deploy-token': t, 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  try {
    assert.equal((await post('/restart', 'wrong')).status, 401);
    const before = dep.manifest(dir);
    const r = await (await post('/restart', token)).json();
    assert.equal(r.restart, true);
    await new Promise((res) => setTimeout(res, 1200));
    assert.equal(exited, 1);
    assert.deepEqual(dep.manifest(dir), before);
    assert.equal(dep.status(dir).pending, null);
    await post('/', token, { files: [f('lib/a.js', 'module.exports = "v2";\n')] }); // ค้าง pending
    assert.equal((await post('/restart', token)).status, 409);
  } finally { srv.close(); }
});
