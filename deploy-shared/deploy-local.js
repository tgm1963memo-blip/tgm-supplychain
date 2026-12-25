'use strict';

// Deploy เว็บขึ้น Vercel จากเครื่องนี้ตรงๆ (ADDED 2026-12-17, ผู้ใช้ขอ "วิธีที่ 2" สำหรับเครื่อง dev)
// ต่างจาก deploy-web.bat (วิธีที่ 1 — ฝากเครื่อง server deploy ผ่าน tunnel-watch.js) ตรงที่ไม่ต้องรอ OneDrive sync
// ต้องมี: Vercel CLI (npm i -g vercel) + ตัวแปร VERCEL_TOKEN ของ Windows user (สร้างที่ vercel.com/account/tokens)
// ห้ามเก็บ token ในโฟลเดอร์นี้ — โฟลเดอร์ sync ผ่าน OneDrive ไปทุกเครื่อง
// กันพลาด:
//   - ที่อยู่ API ใน api-config.js ต้องตอบ /api/health ก่อน (tunnel เปลี่ยนแต่ยัง sync มาไม่ถึง = เว็บล่มทั้งบริษัท)
//   - แสดงไฟล์ต้นทางที่ยังไม่ commit ให้ยืนยันก่อน (โฟลเดอร์ใช้ร่วมกัน งานค้างของคนอื่นจะขึ้นไปด้วย)
//   - ใช้ lock ไฟล์เดียวกับ tunnel-watch.js กัน deploy ชนกับเครื่อง server
//   - link/deploy จากสำเนาชั่วคราว — ไม่แตะ public/.vercel ที่ sync ร่วมกับเครื่อง server
// รัน: node deploy-shared/deploy-local.js [--yes] [--only=supplychain|planning]
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LOCK = path.join(__dirname, '.tunnel-watch.lock');
const LOG = path.join(__dirname, 'tunnel-watch.log');
const APPS = [
  { key: 'supplychain', dir: path.join(ROOT, 'vercel-deploy'), proj: 'tgm-supplychain', alias: 'tss-supplychain.vercel.app' },
  { key: 'planning', dir: path.join(ROOT, 'planning-deploy'), proj: 'tss-planning', alias: 'tss-planning.vercel.app' },
];
const SOURCES = ['index.html', 'shared/approval-workflow.js', 'deploy-shared/report-download.html'];
const args = process.argv.slice(2);
const ASSUME_YES = args.includes('--yes');
const BUILD_ONLY = args.includes('--build-only');   // ทดสอบ build อย่างเดียว ไม่ deploy
const only = (args.find(a => a.startsWith('--only=')) || '').slice(7);

function fail(msg) { console.error('\n✗ ' + msg); process.exit(1); }
function run(cmd, a, cwd, show) {
  return execFileSync(cmd, a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', show ? 'inherit' : 'pipe'], shell: process.platform === 'win32', timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
}
function ask(q) {
  if (ASSUME_YES) return Promise.resolve('y');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(r => rl.question(q, a => { rl.close(); r(a.trim().toLowerCase()); }));
}
function log(msg) { try { fs.appendFileSync(LOG, `${new Date().toISOString()} [${os.hostname()}] ${msg}\n`); } catch (_) { /* ignore */ } }

async function main() {
  // โปรแกรมที่เปิดค้างไว้ก่อนตั้ง VERCEL_TOKEN (เช่น VS Code / Claude Code) จะไม่เห็นค่าใหม่ใน env → อ่านจาก Windows user โดยตรง
  let token = process.env.VERCEL_TOKEN || '';
  if (!token && process.platform === 'win32') {
    try {
      token = execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('VERCEL_TOKEN','User')"],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).trim();
    } catch (_) { token = ''; }
  }
  if (!process.env.VERCEL_SCOPE && process.platform === 'win32') {
    try {
      const sc = execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('VERCEL_SCOPE','User')"],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).trim();
      if (sc) process.env.VERCEL_SCOPE = sc;
    } catch (_) { /* ไม่มี scope */ }
  }
  if (!token && !BUILD_ONLY) fail('ยังไม่ได้ตั้ง VERCEL_TOKEN บนเครื่องนี้ — ดูวิธีตั้งใน deploy-local.bat');
  const tokenArgs = ['--token', token, ...(process.env.VERCEL_SCOPE ? ['--scope', process.env.VERCEL_SCOPE] : [])];
  if (!BUILD_ONLY) try { run('vercel.cmd', ['--version'], ROOT); } catch { fail('ไม่พบ Vercel CLI — ติดตั้งด้วย: npm i -g vercel'); }

  const apps = only ? APPS.filter(a => a.key === only) : APPS;
  if (!apps.length) fail(`--only ต้องเป็น ${APPS.map(a => a.key).join(' หรือ ')}`);

  // 1) ที่อยู่ API ที่จะฝังในเว็บต้องใช้ได้จริง
  const api = require('./api-config').getApiBase();
  process.stdout.write(`ตรวจ API ${api} ... `);
  const ok = await fetch(api + '/api/health', { signal: AbortSignal.timeout(20000) })
    .then(async r => r.ok && (await r.json().catch(() => null))?.ok === true).catch(() => false);
  if (!ok) fail(`${api} ตอบ /api/health ไม่ได้ — tunnel อาจเพิ่งเปลี่ยนแต่ api-config.js ยัง sync มาไม่ถึง รอสักครู่แล้วลองใหม่`);
  console.log('ใช้ได้ ✓');

  // 2) ไฟล์ต้นทางที่ยังไม่ commit
  let dirty = '';
  try { dirty = run('git', ['status', '--short', '--', ...SOURCES], ROOT).trim(); } catch (_) { dirty = '(ตรวจด้วย git ไม่ได้)'; }
  if (dirty && !BUILD_ONLY) {
    console.log('\nไฟล์ต้นทางที่ยังไม่ commit (จะขึ้นเว็บจริงไปด้วย):\n' + dirty);
    if ((await ask('\nยืนยัน deploy? (y/N) ')) !== 'y') fail('ยกเลิก');
  }

  // 3) lock ร่วมกับ tunnel-watch.js บนเครื่อง server
  try {
    const st = fs.statSync(LOCK);
    if (Date.now() - st.mtimeMs < 30 * 60 * 1000) fail('มีการ deploy อื่นกำลังทำอยู่ (deploy-shared/.tunnel-watch.lock) — รอให้เสร็จก่อน');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.writeFileSync(LOCK, `${process.pid}@${os.hostname()}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgm-deploy-'));
  try {
    // build ในโฟลเดอร์ชั่วคราวนอก OneDrive (เกิดจริง 2026-12-17: node_modules ในโฟลเดอร์ OneDrive เป็นไฟล์ online-only
    // ที่เครื่อง dev ดาวน์โหลดไม่ได้ → build ล้ม ERR_INVALID_PACKAGE_CONFIG) — โครงเดียวกับโปรเจกต์ให้ ../ ใน build.js ใช้ได้
    // แพ็กเกจ build เก็บที่ %LOCALAPPDATA%\tgm-deploy ของเครื่องนี้ ติดตั้งครั้งแรกครั้งเดียว · ไม่แตะ public/ ที่เครื่อง server ใช้
    const cache = path.join(process.env.LOCALAPPDATA || os.homedir(), 'tgm-deploy');
    if (!fs.existsSync(path.join(cache, 'node_modules', 'terser')) || !fs.existsSync(path.join(cache, 'node_modules', 'acorn'))) {
      console.log('ติดตั้งแพ็กเกจสำหรับ build (ครั้งแรกครั้งเดียว)...');
      fs.mkdirSync(cache, { recursive: true });
      run('npm', ['i', '--prefix', cache, '--no-audit', '--no-fund', 'terser@^5.51.0', 'acorn@^8.11.3'], cache);
    }
    const ws = path.join(tmpRoot, 'src');
    // คัดลอกทีละไฟล์ — fs.cpSync({recursive}) ของ Node 24.10 บน Windows ปิดโปรแกรมเงียบ ๆ (exit 127, lock ค้าง) เมื่อ path มีภาษาไทย (2026-12-25)
    const copy = rel => {
      const from = path.join(ROOT, rel), to = path.join(ws, rel);
      if (fs.statSync(from).isDirectory()) { fs.mkdirSync(to, { recursive: true }); fs.readdirSync(from).forEach(n => copy(path.join(rel, n))); return; }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    };
    ['index.html', 'shared', 'deploy-shared/api-config.js', 'deploy-shared/api-runtime.js', 'deploy-shared/app-manifest.js',
      'deploy-shared/extract.js', 'deploy-shared/report-download.html'].forEach(copy);
    fs.symlinkSync(path.join(cache, 'node_modules'), path.join(ws, 'node_modules'), 'junction');
    for (const app of apps) {
      console.log(`\n== ${app.alias} ==`);
      const appDir = path.join(ws, path.basename(app.dir));
      fs.mkdirSync(path.join(appDir, 'public'), { recursive: true });
      fs.copyFileSync(path.join(app.dir, 'build.js'), path.join(appDir, 'build.js'));
      run('node', ['build.js'], appDir, true);
      const work = path.join(appDir, 'public');
      app.builtFile = path.join(work, 'index.html');
      if (BUILD_ONLY) { console.log(`build ได้ ${fs.statSync(app.builtFile).size} bytes (--build-only ไม่ deploy)`); continue; }
      run('vercel.cmd', ['link', '--yes', '--project', app.proj, ...tokenArgs], work);
      const out = run('vercel.cmd', ['deploy', '--prod', '--yes', ...tokenArgs], work);
      const urls = out.match(new RegExp(`https://${app.proj}-[a-z0-9]+-[a-z0-9-]+\\.vercel\\.app`, 'g')) || [];
      const dep = urls[urls.length - 1];
      if (!dep) throw new Error(`${app.proj}: ไม่พบ URL ของ deployment ในผลลัพธ์ vercel\n${out.slice(-800)}`);
      run('vercel.cmd', ['alias', 'set', dep, app.alias, ...tokenArgs], work);
      log(`deploy-local: ${app.proj} ${dep} → ${app.alias}`);
      console.log(`deploy ${dep} → ${app.alias}`);

      const built = fs.readFileSync(app.builtFile, 'utf8').replace(/^﻿/, ''); // fetch().text() ตัด BOM ทิ้ง
      let live = false;
      for (let i = 0; i < 6 && !live; i++) {
        if (i) await new Promise(r => setTimeout(r, 5000));
        live = await fetch(`https://${app.alias}/?t=${Date.now()}`, { signal: AbortSignal.timeout(30000) })
          .then(r => r.text()).then(h => h === built).catch(() => false);
      }
      console.log(live ? 'ตรวจแล้ว เว็บจริงเป็นเวอร์ชันใหม่ ✓' : 'ยังไม่เห็นเวอร์ชันใหม่ — ลอง Ctrl+F5 อีกครั้งใน 1-2 นาที');
    }
    console.log('\n✓ เสร็จ');
  } catch (e) {
    // ไม่เรียก fail() ตรงนี้ — process.exit จะข้าม finally ทำให้ lock ค้างจน tunnel-watch บนเครื่อง server ไม่ทำงาน 30 นาที
    log(`deploy-local ล้ม: ${e.message}`);
    console.error(`\n✗ deploy ไม่สำเร็จ: ${e.message}${e.stderr ? '\n' + String(e.stderr).replaceAll(token, '***').slice(-800) : ''}`);
    process.exitCode = 1;
  } finally {
    try { fs.unlinkSync(LOCK); } catch (_) { /* ignore */ }
    // ลบ junction ก่อน กันการลบโฟลเดอร์ทะลุไปถึงแพ็กเกจใน cache
    try { fs.unlinkSync(path.join(tmpRoot, 'src', 'node_modules')); } catch (_) { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}
main().catch(e => fail(e.message));
