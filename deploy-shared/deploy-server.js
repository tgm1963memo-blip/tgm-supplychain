'use strict';

// Deploy โค้ด server/ จากเครื่องนี้ขึ้นเครื่อง server ผ่าน API (2026-12-21) — ไม่ต้องรอ OneDrive · ไม่ต้องรีโมตเข้าเครื่อง server
//   node deploy-shared/deploy-server.js            ดูว่าไฟล์ไหนต่างจาก server (ยังไม่ส่ง)
//   node deploy-shared/deploy-server.js --yes      ส่งไฟล์ที่ต่างทั้งหมด แล้วรอ server เปิดใหม่ + ยืนยัน
//   node deploy-shared/deploy-server.js --yes lib/a.js routes/b.js   ส่งเฉพาะไฟล์ที่ระบุ
//   node deploy-shared/deploy-server.js --status   ดูผล deploy ล่าสุด
//   node deploy-shared/deploy-server.js --rollback ย้อน deploy ล่าสุดที่ยืนยันแล้ว
//   node deploy-shared/deploy-server.js --restart  บังคับเปิด server ใหม่ (ไฟล์ตรงกันแล้วจาก OneDrive แต่ยังรันโค้ดเก่า)
// token: env TGM_DEPLOY_TOKEN หรือไฟล์ deploy-shared/.server-deploy-token (ไม่อยู่ใน git) ต้องตรงกับ DEPLOY_TOKEN ใน server/.env ของเครื่อง server
// ฝั่ง server: server/routes/serverDeploy.js + server/lib/serverDeploy.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { getApiBase } = require('./api-config');
const dep = require('../server/lib/serverDeploy');

const SERVER_DIR = path.join(__dirname, '..', 'server');
const TOKEN_FILE = path.join(__dirname, '.server-deploy-token');
const IGNORE_FILE = path.join(__dirname, 'deploy-server-ignore.txt');

// สำเนาชนกันของ OneDrive (ชื่อ-ชื่อเครื่อง.js) และรายการใน deploy-server-ignore.txt ไม่ส่ง
function ignoreRules() {
  const pats = ['-Thitiwat-Boom.', `-${os.hostname()}.`];
  try { pats.push(...fs.readFileSync(IGNORE_FILE, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))); } catch { /* ไม่มีไฟล์ */ }
  return (rel) => pats.some((p) => rel.includes(p));
}

function token() {
  const t = (process.env.TGM_DEPLOY_TOKEN || (fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8') : '')).trim();
  if (t.length < 32) throw new Error(`ไม่พบ token — ใส่ไว้ใน ${TOKEN_FILE} (ต้องตรงกับ DEPLOY_TOKEN ใน server/.env ของเครื่อง server)`);
  return t;
}

async function call(method, url, body) {
  const res = await fetch(getApiBase() + url, {
    method,
    headers: { 'x-deploy-token': token(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180000),
  });
  const text = await res.text();
  let j; try { j = JSON.parse(text); } catch { j = { error: text.slice(0, 300) }; }
  if (res.status === 404 && url === '/api/_deploy/restart') throw new Error('server ที่รันอยู่ยังเป็นโค้ดก่อนมี --restart — ต้องเปิด server ใหม่ด้วยมือ (restart บริการ NSSM) ครั้งเดียว ครั้งต่อไปใช้ --restart ได้');
  if (res.status === 404 && url.startsWith('/api/_deploy')) throw new Error('server ยังไม่มีช่องทาง deploy (หรือยังไม่ได้ตั้ง DEPLOY_TOKEN) — ต้องลง zip ครั้งแรกด้วยมือก่อน');
  if (!res.ok) throw new Error(`${res.status}: ${j.error || text.slice(0, 300)}`);
  return j;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const when = (ms) => new Date(ms).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });

async function waitResult(id, oldPid) {
  const until = Date.now() + 3 * 60000;
  let seenNew = false;
  process.stdout.write('รอ server เปิดใหม่');
  while (Date.now() < until) {
    await sleep(3000);
    process.stdout.write('.');
    let s;
    try { s = await call('GET', '/api/_deploy/status'); } catch { continue; } // ระหว่างปิด/เปิด
    if (s.pid !== oldPid) seenNew = true;
    const r = s.result;
    if (seenNew && r && r.id === id && r.status === 'ok') { console.log(''); return r; }
    if (r && r.id === id && r.status === 'rolled_back') { console.log(''); return r; }
  }
  console.log('');
  return { status: 'timeout' };
}

function printResult(r) {
  if (r.status === 'ok') console.log(`\x1b[32mOK: deploy ${r.id} ใช้งานแล้ว (${(r.replaced || []).length + (r.added || []).length} ไฟล์)\x1b[0m`);
  else if (r.status === 'rolled_back') console.log(`\x1b[31mล้มเหลว: server เปิดไม่ขึ้น — คืนไฟล์เดิมให้แล้ว\x1b[0m\n${r.error || ''}`);
  else console.log(`\x1b[33mยังไม่ได้ผลใน 3 นาที — ดูด้วย: node deploy-shared/deploy-server.js --status\x1b[0m`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--status')) { const s = await call('GET', '/api/_deploy/status'); console.log(JSON.stringify(s, null, 2)); return; }
  if (args.includes('--restart')) {
    const before = await call('GET', '/api/_deploy/status');
    console.log(`server: ${getApiBase()} (pid ${before.pid}, เปิดมา ${Math.round(before.uptime / 60)} นาที)`);
    await call('POST', '/api/_deploy/restart');
    const until = Date.now() + 3 * 60000;
    process.stdout.write('รอ server เปิดใหม่');
    while (Date.now() < until) {
      await sleep(3000);
      process.stdout.write('.');
      let s;
      try { s = await call('GET', '/api/_deploy/status'); } catch { continue; } // ระหว่างปิด/เปิด
      if (s.pid !== before.pid) { console.log(`\n\x1b[32mOK: เปิดใหม่แล้ว (pid ${s.pid})\x1b[0m`); return; }
    }
    console.log('\n\x1b[33mยังไม่เห็น server เปิดใหม่ใน 3 นาที — เช็คบริการ NSSM บนเครื่อง server\x1b[0m');
    process.exitCode = 1;
    return;
  }
  if (args.includes('--rollback')) {
    const before = await call('GET', '/api/_deploy/status');
    const out = await call('POST', '/api/_deploy/rollback');
    console.log(`ย้อน: ${out.changed.join(', ')}`);
    if (out.id) printResult(await waitResult(out.id, before.pid));
    return;
  }
  const yes = args.includes('--yes');
  const only = args.filter((a) => !a.startsWith('--')).map((a) => a.replace(/\\/g, '/').replace(/^server\//, ''));
  for (const rel of only) if (!dep.isDeployable(rel)) throw new Error(`${rel}: ส่งผ่านช่องทางนี้ไม่ได้ (${dep.PROTECTED.includes(rel) ? 'ไฟล์ที่ต้องลงด้วยมือ' : 'path/นามสกุลไม่อยู่ในรายการ'})`);

  console.log(`server: ${getApiBase()}`);
  const remote = await call('GET', '/api/_deploy/manifest');
  const ignored = ignoreRules();
  const local = only.length ? only : dep.listFiles(SERVER_DIR).filter((rel) => !ignored(rel));
  const changes = [];
  for (const rel of local) {
    const p = path.join(SERVER_DIR, rel);
    let buf;
    try { buf = fs.readFileSync(p); } catch (e) { throw new Error(`อ่าน ${rel} ไม่ได้ (${e.code || e.message}) — ไฟล์อาจยังไม่ได้ดาวน์โหลดจาก OneDrive`); }
    const sha = dep.sha256(buf);
    const r = remote.files[rel];
    if (r && r.sha === sha) continue;
    changes.push({ rel, buf, sha, isNew: !r, serverNewer: r && r.mtime > fs.statSync(p).mtimeMs + 60000, serverMtime: r && r.mtime });
  }
  if (!changes.length) {
    console.log('ไฟล์บน server ตรงกับเครื่องนี้ทุกไฟล์ — ไม่มีอะไรต้องส่ง');
    // ไฟล์อาจมาทาง OneDrive หลัง server เปิด → process ยังรันโค้ดเก่า
    const startedAt = Date.now() - (remote.uptime || 0) * 1000;
    const newer = Object.entries(remote.files).filter(([rel, r]) => local.includes(rel) && r.mtime > startedAt).map(([rel]) => rel);
    if (remote.uptime && newer.length) {
      console.log(`\x1b[33mแต่ server เปิดตั้งแต่ ${when(startedAt)} ก่อนไฟล์เหล่านี้ถูกแก้ = ยังรันโค้ดเก่า:\x1b[0m`);
      for (const rel of newer.slice(0, 10)) console.log(`  ${rel}`);
      if (newer.length > 10) console.log(`  …อีก ${newer.length - 10} ไฟล์`);
      console.log('สั่งเปิดใหม่ด้วย: node deploy-shared/deploy-server.js --restart');
    }
    return;
  }

  console.log(`ไฟล์ที่ต่างจาก server ${changes.length} ไฟล์:`);
  for (const c of changes) {
    const tag = c.isNew ? '\x1b[36mใหม่\x1b[0m' : c.serverNewer ? `\x1b[33mแก้ (ไฟล์บน server ใหม่กว่า ${when(c.serverMtime)} — เช็คก่อนทับ)\x1b[0m` : 'แก้';
    console.log(`  ${c.rel}  ${tag}`);
  }
  if (!yes) { console.log('\nยังไม่ได้ส่ง — ถ้ารายการถูกต้อง รันอีกครั้งพร้อม --yes (หรือระบุเฉพาะไฟล์ที่จะส่ง)'); return; }

  const before = await call('GET', '/api/_deploy/status');
  const out = await call('POST', '/api/_deploy', { by: os.hostname(), files: changes.map((c) => ({ path: c.rel, sha: c.sha, b64: c.buf.toString('base64') })) });
  if (!out.restart) { console.log('server มีไฟล์ชุดนี้อยู่แล้ว — ไม่ต้องเปิดใหม่'); return; }
  console.log(`ส่งแล้ว ${out.changed.length} ไฟล์ (deploy ${out.id})`);
  printResult(await waitResult(out.id, before.pid));
}

main().catch((e) => { console.error(`\x1b[31m${e.message}\x1b[0m`); process.exit(1); });
