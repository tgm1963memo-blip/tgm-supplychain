'use strict';

// Deploy โค้ด server จากเครื่องพัฒนาผ่าน API (2026-12-21, ผู้ใช้ขอ "deploy จากเครื่องนี้ได้เลย")
// เดิมพึ่ง OneDrive sync ไฟล์ไปเครื่อง server — sync ค้างบ่อย ไฟล์ไปไม่ครบชุด (รายงานรายสัปดาห์ล้ม 21/12)
//
// ขั้นตอน: เครื่องพัฒนา (deploy-shared/deploy-server.js) ขอ manifest (sha256 ทุกไฟล์) → ส่งเฉพาะไฟล์ที่ต่าง
// → server ตรวจ path + syntax ในโฟลเดอร์พัก → สำรองไฟล์เดิม → เขียนทับ → ออกจาก process (NSSM เปิดใหม่ใน 3 วิ)
// → ตอนเปิดใหม่ bootGuard นับครั้ง: เปิดไม่ขึ้น 2 ครั้งติด = คืนไฟล์เดิมอัตโนมัติ · ขึ้นได้นาน 15 วิ = ยืนยันสำเร็จ
//
// ไฟล์นี้, routes/serverDeploy.js และ server.js ส่งผ่านช่องทางนี้ไม่ได้ (PROTECTED) — ตัวคืนไฟล์ต้องไม่พังเพราะ deploy เอง
// ไม่แตะ .env, ฐานข้อมูล, node_modules, package*.json (ต้อง npm install เอง), ไฟล์ .ps1/.bat (รันเป็น SYSTEM)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DIRS = ['lib', 'routes', 'jobs', 'middleware', 'scripts', 'tests', 'wms', 'db', 'tools'];
const ROOT_FILES = ['app.js'];
const EXTS = ['.js', '.json', '.sql'];
const PROTECTED = ['server.js', 'lib/serverDeploy.js', 'routes/serverDeploy.js'];
const MAX_FILE = 10 * 1024 * 1024;
const CONFIRM_MS = 15000;
const MAX_BOOTS = 2;

// path แบบ "lib/x.js" (คั่นด้วย /) ที่ยอมให้ deploy — ปฏิเสธ .., path เต็ม, โฟลเดอร์/ไฟล์ที่ขึ้นต้นด้วยจุด, node_modules
function isDeployable(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 200) return false;
  if (/[\\:*?"<>|\x00-\x1f]/.test(rel) || rel.startsWith('/')) return false;
  const seg = rel.split('/');
  if (seg.some((s) => !s || s === '.' || s === '..' || s.startsWith('.') || s === 'node_modules')) return false;
  if (PROTECTED.includes(rel)) return false;
  if (!EXTS.includes(path.extname(rel).toLowerCase())) return false;
  if (seg.length === 1) return ROOT_FILES.includes(rel);
  return DIRS.includes(seg[0]);
}

// ไฟล์ที่ deploy ได้ทั้งหมดใน serverDir → [rel] (ใช้ทั้งฝั่ง server ทำ manifest และฝั่งเครื่องพัฒนาหาไฟล์ที่ต่าง)
function listFiles(serverDir) {
  const out = [];
  const walk = (rel) => {
    let ents;
    try { ents = fs.readdirSync(path.join(serverDir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!e.name.startsWith('.') && e.name !== 'node_modules') walk(r); }
      else if (e.isFile() && isDeployable(r)) out.push(r);
    }
  };
  for (const f of ROOT_FILES) if (fs.existsSync(path.join(serverDir, f))) out.push(f);
  for (const d of DIRS) walk(d);
  return out.sort();
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function manifest(serverDir) {
  const files = {};
  for (const rel of listFiles(serverDir)) {
    const p = path.join(serverDir, rel);
    try { files[rel] = { sha: sha256(fs.readFileSync(p)), mtime: fs.statSync(p).mtimeMs }; } catch { /* ไฟล์หายระหว่างอ่าน */ }
  }
  return files;
}

// โฟลเดอร์สถานะ/สำรอง — DEPLOY_DIR (ถ้าตั้ง) หรือ server/.deploy
const stateDir = (serverDir) => process.env.DEPLOY_DIR || path.join(serverDir, '.deploy');
const pendingPath = (serverDir) => path.join(stateDir(serverDir), 'pending.json');
const resultPath = (serverDir) => path.join(stateDir(serverDir), 'result.json');
const lastPath = (serverDir) => path.join(stateDir(serverDir), 'last.json');
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };

function writeAtomic(target, buf) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.deploy-tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, target);
}

// ตรวจไฟล์ที่ส่งมา (ยังไม่เขียนทับของจริง) → [{rel, buf}] หรือ throw พร้อมรายการปัญหา
function validate(serverDir, files) {
  if (!Array.isArray(files) || !files.length) throw Object.assign(new Error('ไม่มีไฟล์'), { status: 400 });
  const problems = [], out = [], seen = new Set();
  for (const f of files) {
    const rel = f && f.path;
    if (!isDeployable(rel)) { problems.push(`${rel}: path นี้ deploy ไม่ได้`); continue; }
    if (seen.has(rel)) { problems.push(`${rel}: ซ้ำ`); continue; }
    seen.add(rel);
    const buf = Buffer.from(String(f.b64 || ''), 'base64');
    if (buf.length > MAX_FILE) { problems.push(`${rel}: ใหญ่เกิน ${MAX_FILE / 1048576} MB`); continue; }
    if (f.sha && sha256(buf) !== f.sha) { problems.push(`${rel}: เนื้อไฟล์ไม่ตรง sha (ส่งมาไม่ครบ)`); continue; }
    out.push({ rel, buf });
  }
  if (problems.length) throw Object.assign(new Error(problems.join('\n')), { status: 400 });
  // ตรวจ syntax ในโฟลเดอร์พัก — .js ด้วย node --check, .json ด้วย JSON.parse
  const stage = path.join(stateDir(serverDir), `stage-${Date.now()}`);
  try {
    for (const { rel, buf } of out) {
      const ext = path.extname(rel).toLowerCase();
      if (ext === '.json') {
        try { JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { problems.push(`${rel}: JSON ผิด (${e.message})`); }
      } else if (ext === '.js') {
        const p = path.join(stage, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, buf);
        try { execFileSync(process.execPath, ['--check', p], { stdio: 'pipe', timeout: 30000 }); } catch (e) {
          problems.push(`${rel}: syntax ผิด\n${String(e.stderr || e.message).split('\n').slice(0, 6).join('\n')}`);
        }
      }
    }
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  if (problems.length) throw Object.assign(new Error(problems.join('\n')), { status: 400 });
  return out;
}

// สำรองไฟล์เดิม แล้วเขียนไฟล์ใหม่ → บันทึก pending.json ให้ bootGuard ตรวจตอนเปิดใหม่
function apply(serverDir, files, { by = '' } = {}) {
  if (readJson(pendingPath(serverDir))) throw Object.assign(new Error('มี deploy ก่อนหน้ารอยืนยันอยู่ — รอสักครู่แล้วลองใหม่'), { status: 409 });
  const checked = validate(serverDir, files);
  const id = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const backup = path.join(stateDir(serverDir), 'backups', id);
  const replaced = [], added = [];
  for (const { rel, buf } of checked) {
    const target = path.join(serverDir, rel);
    if (fs.existsSync(target)) {
      if (sha256(fs.readFileSync(target)) === sha256(buf)) continue; // เหมือนเดิม
      fs.mkdirSync(path.dirname(path.join(backup, rel)), { recursive: true });
      fs.copyFileSync(target, path.join(backup, rel));
      replaced.push(rel);
    } else added.push(rel);
  }
  const changed = [...replaced, ...added];
  if (!changed.length) return { id: null, changed: [], restart: false };
  const rec = { id, at: new Date().toISOString(), by, replaced, added, backup, boots: 0 };
  writeJson(pendingPath(serverDir), rec);
  try {
    for (const { rel, buf } of checked) if (changed.includes(rel)) writeAtomic(path.join(serverDir, rel), buf);
  } catch (e) {
    restore(serverDir, rec);
    fs.rmSync(pendingPath(serverDir), { force: true });
    throw new Error(`เขียนไฟล์ไม่สำเร็จ คืนไฟล์เดิมแล้ว: ${e.message}`);
  }
  writeJson(resultPath(serverDir), { id, status: 'restarting', at: rec.at, replaced, added });
  return { id, changed, replaced, added, restart: true };
}

function restore(serverDir, rec) {
  for (const rel of rec.replaced || []) {
    try { writeAtomic(path.join(serverDir, rel), fs.readFileSync(path.join(rec.backup, rel))); } catch (e) { console.error('[deploy] คืนไฟล์ไม่ได้', rel, e.message); }
  }
  for (const rel of rec.added || []) fs.rmSync(path.join(serverDir, rel), { force: true });
}

// เรียกบรรทัดแรก ๆ ของ server.js (ก่อน require app) — ถ้ามี deploy รอยืนยัน: นับรอบเปิด, เปิดไม่ขึ้นครบ MAX_BOOTS = คืนไฟล์เดิม
// คืน confirm() ให้เรียกหลัง listen ได้ (ยืนยันเมื่ออยู่รอดครบ CONFIRM_MS)
function bootGuard(serverDir) {
  const rec = readJson(pendingPath(serverDir));
  if (!rec) return () => {};
  if (rec.boots >= MAX_BOOTS) {
    console.error(`[deploy] ${rec.id}: เปิด server ไม่ขึ้น ${rec.boots} ครั้ง — คืนไฟล์เดิม`);
    restore(serverDir, rec);
    fs.rmSync(pendingPath(serverDir), { force: true });
    writeJson(resultPath(serverDir), { id: rec.id, status: 'rolled_back', at: new Date().toISOString(), error: rec.error || 'เปิด server ไม่ขึ้น', replaced: rec.replaced, added: rec.added });
    return () => {};
  }
  rec.boots += 1;
  writeJson(pendingPath(serverDir), rec);
  // จับ error ตอนเปิด (เช่น require ไฟล์ใหม่ไม่ผ่าน) เก็บไว้รายงาน แล้วออก ให้ NSSM เปิดใหม่ → รอบถัดไปคืนไฟล์
  const onCrash = (e) => {
    try { const cur = readJson(pendingPath(serverDir)); if (cur) writeJson(pendingPath(serverDir), { ...cur, error: String((e && e.stack) || e).slice(0, 1500) }); } catch { /* ignore */ }
    console.error('[deploy] server ล้มหลัง deploy', e);
    process.exit(1);
  };
  process.on('uncaughtException', onCrash);
  let done = false;
  return function confirm() {
    if (done) return;
    done = true;
    setTimeout(() => {
      process.removeListener('uncaughtException', onCrash);
      const cur = readJson(pendingPath(serverDir));
      if (!cur || cur.id !== rec.id) return;
      fs.rmSync(pendingPath(serverDir), { force: true });
      writeJson(lastPath(serverDir), { id: cur.id, at: cur.at, replaced: cur.replaced, added: cur.added, backup: cur.backup });
      writeJson(resultPath(serverDir), { id: cur.id, status: 'ok', at: new Date().toISOString(), replaced: cur.replaced, added: cur.added });
      console.log(`[deploy] ${cur.id}: ยืนยันสำเร็จ (${cur.replaced.length + cur.added.length} ไฟล์)`);
    }, CONFIRM_MS).unref();
  };
}

// ย้อน deploy ล่าสุดที่ยืนยันแล้ว (กรณีเปิดขึ้นแต่ทำงานผิด) — ใช้ pending เดิมเพื่อให้ bootGuard ยืนยันรอบคืนไฟล์ด้วย
function rollbackLast(serverDir) {
  if (readJson(pendingPath(serverDir))) throw Object.assign(new Error('มี deploy รอยืนยันอยู่'), { status: 409 });
  const last = readJson(lastPath(serverDir));
  if (!last) throw Object.assign(new Error('ไม่มี deploy ก่อนหน้าให้ย้อน'), { status: 404 });
  const files = [
    ...last.replaced.map((rel) => ({ path: rel, b64: fs.readFileSync(path.join(last.backup, rel)).toString('base64') })),
  ];
  for (const rel of last.added) fs.rmSync(path.join(serverDir, rel), { force: true });
  fs.rmSync(lastPath(serverDir), { force: true });
  if (!files.length) return { id: null, changed: last.added, restart: true };
  return apply(serverDir, files, { by: `rollback ${last.id}` });
}

const status = (serverDir) => ({ pending: readJson(pendingPath(serverDir)), result: readJson(resultPath(serverDir)), last: readJson(lastPath(serverDir)) });

module.exports = { isDeployable, listFiles, manifest, validate, apply, bootGuard, rollbackLast, status, sha256, PROTECTED, MAX_BOOTS };
