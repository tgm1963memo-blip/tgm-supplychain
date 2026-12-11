// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createRequire } = require('module');

// Sales Forecast (/api/fc + pgSalesFc) — ทดสอบผ่านหน้าเว็บจริงกับ server จริงที่ใช้ DB ในหน่วยความจำ
// (ไม่แตะ DB ที่ BASE_URL / production) ข้อมูลสร้างขึ้นเองทั้งหมด วันที่คิดจากวันนี้
// ครอบคลุม: กรอกรายเดือน + Enter, แบ่งครึ่งสัปดาห์, ล่วงหน้า 2 เดือน, นำเข้าไฟล์ห้าง, ความแม่นยำ,
// สินค้าร่วมของ planner, สิทธิ์ฝั่ง server และ XSS จากชื่อสินค้า/ลูกค้า/ไฟล์ที่นำเข้า
const serverRequire = createRequire(path.join(__dirname, '..', '..', 'server', 'package.json'));
const XSS = '<img src=x onerror="window.__xss=(window.__xss||0)+1">';

test.describe.configure({ mode: 'serial' });

let server, db, BASE, tokens = {}, ym, lf, tmpDir;

test.beforeAll(async ({}, testInfo) => {
  const { DatabaseSync } = require('node:sqlite');
  const { runMigrations } = require('../../server/db/migrations.js');
  const { buildApp } = require('../../server/app.js');
  const { createSession } = require('../../server/middleware/auth.js');
  const cal = require('../../server/lib/fcCalendar.js');
  const fb = require('../../server/lib/fcBaseline.js');
  const bcrypt = serverRequire('bcryptjs');

  db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../../server/db/schema.sql'), 'utf8'));
  runMigrations(db);
  fb.clearUnitCache();
  const hash = bcrypt.hashSync('test1234', 8);
  for (const [uid, role, dept, codes] of [
    ['E2E_S1', 'sales_officer', 'ฝ่ายขายร้านค้า', '500'],
    ['E2E_S2', 'sales_officer', 'ฝ่ายขายร้านค้า', '600'],
    ['E2E_M1', 'sales_officer', 'แผนกขายธุรกิจค้าปลีก', '213'],
    ['E2E_SM', 'sales_manager', 'ฝ่ายขายร้านค้า', '500'],
    ['E2E_PL', 'planning_manager', 'Planning', ''],
  ]) {
    db.prepare('INSERT INTO sc_users(uid,name,role,department,position,slm_codes,pwd_hash,is_active) VALUES(?,?,?,?,?,?,?,1)')
      .run(uid, uid, role, dept, role === 'sales_manager' ? 'Sales Manager' : 'Sales', codes || null, hash);
    tokens[uid] = createSession(db, uid).token;
  }
  for (const [code, name, slm] of [['K1', 'ร้านเจ๊ ' + XSS, '500'], ['K2', 'ร้านของคนอื่น', '600'], ['MK1', 'Makro สาขา 1', '213'], ['MK2', 'Makro สาขา 2', '213']]) {
    db.prepare('INSERT INTO customers(code,name,slm_id,is_active) VALUES(?,?,?,1)').run(code, name, slm);
  }
  db.prepare("INSERT INTO customer_profiles(code,name,corporate,exec_channel) VALUES('MK1','Makro สาขา 1','Makro','makro'),('MK2','Makro สาขา 2','Makro','makro')").run();
  for (const [code, name] of [['A', 'ไส้กรอกรวม'], ['B', 'ไส้กรอก Makro ' + XSS], ['C', 'แฮม Makro'], ['D', 'ลูกชิ้นร้านเจ๊'], ['E', 'เบคอนร้านเจ๊']]) {
    db.prepare("INSERT INTO products(code,name,unit) VALUES(?,?,'แพค')").run(code, name);
  }
  lf = fb.lastFullMonth();
  ym = cal.addMonths(fb.ymOf(), 1);
  const ins = db.prepare("INSERT INTO sales_lines_monthly(company,ym,cust_code,slm_code,sku,unit_code,qty,qty_base,amount) VALUES('TSS',?,?,?,?,'',?,?,?)");
  for (const m of [lf, cal.addMonths(lf, -1), cal.addMonths(lf, -2)]) {
    ins.run(m, 'K1', '500', 'A', 100, 100, 1000);
    ins.run(m, 'K1', '500', 'D', 40, 40, 400);
    ins.run(m, 'K1', '500', 'E', 20, 20, 200);
    ins.run(m, 'K2', '600', 'A', 50, 50, 500);
    ins.run(m, 'MK1', '213', 'A', 100, 100, 1000);
    ins.run(m, 'MK1', '213', 'B', 60, 60, 600);
    ins.run(m, 'MK2', '213', 'B', 30, 30, 300);
    ins.run(m, 'MK1', '213', 'C', 20, 20, 200);
  }
  // ยอดขายจริงรายวันของเดือนที่ผ่านมา (ใช้ในรายงานความแม่นยำ): D ขายร้านเจ๊ 60 + 40 = 100
  const insD = db.prepare("INSERT INTO sales_lines_daily(company,d,cust_code,slm_code,sku,unit_code,qty,qty_base,amount) VALUES('TSS',?,?,?,?,'',?,?,?)");
  insD.run(`${lf}-05`, 'K1', '500', 'D', 60, 60, 600);
  insD.run(`${lf}-20`, 'K1', '500', 'D', 40, 40, 400);

  const app = buildApp(db, {});
  const port = 3960 + testInfo.workerIndex;
  BASE = `http://127.0.0.1:${port}`;
  await new Promise(r => { server = app.listen(port, '127.0.0.1', r); });
  // ประเภทสินค้าอัตโนมัติ (A ร่วม, B/C เฉพาะห้าง, D/E เฉพาะร้านเจ๊)
  const r = await api('/sku-class/auto', 'POST', {}, 'E2E_PL');
  expect(r.status).toBe(200);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfc-e2e-'));
});

test.afterAll(async () => {
  if (server) await new Promise(r => server.close(r));
  try { db.close(); } catch { /* closed */ }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(route, method = 'GET', body, uid = 'E2E_PL') {
  const r = await fetch(`${BASE}/api/fc${route}`, {
    method,
    headers: { Authorization: `Bearer ${tokens[uid]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch { /* empty */ }
  return { status: r.status, data };
}

/** เข้าสู่ระบบผ่านหน้าจอ login จริง แล้วเปิดเมนู Sales Forecast */
async function login(page, uid) {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.fill('#l-uid', uid);
  await page.fill('#l-pwd', 'test1234');
  await page.evaluate(() => doLogin());
  await page.waitForFunction(() => typeof CURRENT_USER !== 'undefined' && CURRENT_USER && CURRENT_USER.uid);
  await page.evaluate(() => nav('forecast'));
  await page.waitForSelector('.sfc-tabs');
  return errors;
}
async function openUnit(page, key) {
  await page.locator(`.sfc-unit[data-k="${key}"]`).click();
  await page.waitForFunction(k => _sfcState().ud?.unit?.plan_key === k && document.querySelector('#sfc-grid tr[data-rid]'), key);
}
const rowQty = (page, sku) => page.evaluate(s => _sfcState().ud.rows.find(r => r.kind === 'base' && r.sku === s)?.line?.qty ?? null, sku);

test('ร้านค้า: กรอกรายเดือน Enter ไปแถวถัดไป บันทึกจริง และแบ่งครึ่งสัปดาห์รวมเท่ายอดเดือน', async ({ page }) => {
  const errors = await login(page, 'E2E_S1');
  // เห็นเฉพาะลูกค้าของตัวเอง
  const units = await page.$$eval('.sfc-unit', els => els.map(e => e.dataset.k));
  expect(units).toContain('K:K1');
  expect(units).not.toContain('K:K2');
  expect(units).not.toContain('C:Makro');
  await openUnit(page, 'K:K1');

  const inputs = page.locator('#sfc-grid .sfc-q:not(.sfc-qa)');
  const rids = await page.$$eval('#sfc-grid tr[data-rid]', trs => trs.map(t => t.dataset.rid));
  await inputs.nth(0).fill('120');
  await inputs.nth(0).press('Enter');
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('tr')?.dataset.rid)).toBe(rids[1]);
  const sku0 = rids[0].split('|')[0];
  await expect.poll(() => rowQty(page, sku0)).toBe(120);
  // ไม่เกิด conflict ปลอมจาก change ซ้ำตอน blur
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await expect(page.locator('#sfc-saved')).not.toHaveClass(/bad/);

  // DB จริง: แถวเดียว ยอด 120 แบ่งครึ่งสัปดาห์ครบ
  const line = db.prepare("SELECT id, qty FROM fc_lines WHERE ym=? AND plan_key='K:K1' AND sku=? AND kind='base'").get(ym, sku0);
  expect(line.qty).toBe(120);
  const sum = db.prepare('SELECT SUM(qty) s FROM fc_alloc WHERE line_id=?').get(line.id).s;
  expect(sum).toBe(120);

  // เปิดรายละเอียดแถว → ช่องครึ่งสัปดาห์
  await page.evaluate(rid => { _sfcToggle(rid); }, rids[0]);
  await page.waitForSelector('.sfc-alloc .sfc-hb input');
  const halves = await page.$$eval('.sfc-alloc .sfc-hb input', els => els.map(e => Number(e.value)));
  expect(halves.reduce((s, v) => s + v, 0)).toBe(120);

  // reload แล้วค่ายังอยู่
  await page.evaluate(() => _sfcLoadUnit());
  await expect.poll(() => rowQty(page, sku0)).toBe(120);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(errors).toEqual([]);
});

test('ห้าง: corporate Makro + ล่วงหน้า 2 เดือน บันทึกและโหลดกลับได้', async ({ page }) => {
  const errors = await login(page, 'E2E_M1');
  await openUnit(page, 'C:Makro');
  await page.locator('.sfc-ck input').filter({ hasNot: page.locator('xx') }).evaluateAll(els => {
    const c = els.find(i => i.parentElement.textContent.includes('ล่วงหน้า')); c.click();
  });
  await page.waitForSelector('#sfc-grid .sfc-qa');
  expect(await page.locator('#sfc-grid th.ah').count()).toBe(2);
  const qa = page.locator('#sfc-grid .sfc-qa').first();
  const aheadYm = await qa.getAttribute('data-ym');
  await qa.fill('778');
  await qa.press('Tab');
  await expect.poll(() => db.prepare("SELECT qty FROM fc_lines WHERE ym=? AND plan_key='C:Makro' AND kind='base' AND qty=778").get(aheadYm)?.qty).toBe(778);
  await page.evaluate(() => _sfcLoadUnit());
  await expect(page.locator('#sfc-grid .sfc-qa').first()).toHaveValue('778');

  // ยอดเดือนหลักของ corporate กระจายลงสาขา MK1 / MK2
  const main = page.locator('#sfc-grid tr[data-rid^="B|base"] .sfc-q:not(.sfc-qa)');
  await main.fill('90');
  await main.press('Tab');
  await expect.poll(() => db.prepare("SELECT COUNT(*) n, ROUND(SUM(b.share),6) s FROM fc_branch_split b JOIN fc_lines l ON l.id=b.line_id WHERE l.ym=? AND l.plan_key='C:Makro' AND l.sku='B'").get(ym)).toEqual({ n: 2, s: 1 });
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(errors).toEqual([]);
});

test('ห้าง: นำเข้าไฟล์ forecast ของห้าง รวมสาขา จับคู่รหัสห้าง และจำการจับคู่', async ({ page }) => {
  const errors = await login(page, 'E2E_M1');
  await openUnit(page, 'C:Makro');
  const csv = path.join(tmpDir, 'makro.csv');
  fs.writeFileSync(csv, [
    'ใบสั่งซื้อล่วงหน้า Makro',
    'Article,Description,Branch,Order Qty',
    'C,แฮม,สาขา A,10',
    'C,แฮม,สาขา B,15',
    `MK-999,${XSS.replace(/,/g, ' ')},สาขา A,4`,
    'MK-999,ห้างตั้งชื่อเอง,สาขา B,6',
  ].join('\n'));
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.evaluate(() => _sfcImportPick())]);
  await chooser.setFiles(csv);
  await page.waitForFunction(() => _sfcState().imp && document.querySelector('.sfc-imp'));
  const guess = await page.evaluate(() => _sfcImportAgg().map(x => [x.code, x.qty, x.sku || null]));
  expect(guess).toEqual([['C', 25, 'C'], ['MK-999', 10, null]]);
  await page.evaluate(() => { const I = _sfcState().imp; I.edit['MK-999'] = { sku: 'B', factor: '2' }; _sfcImportDlg(); });
  await page.evaluate(() => _sfcImportApply());
  await expect.poll(() => rowQty(page, 'C')).toBe(25);
  expect(await rowQty(page, 'B')).toBe(20);
  expect(db.prepare("SELECT sku, factor FROM fc_item_map WHERE map_key='C:Makro' AND ext_code='MK-999'").get()).toEqual({ sku: 'B', factor: 2 });

  // รอบสองจำการจับคู่ได้
  const [ch2] = await Promise.all([page.waitForEvent('filechooser'), page.evaluate(() => _sfcImportPick())]);
  await ch2.setFiles(csv);
  await page.waitForFunction(() => document.querySelector('.sfc-imp'));
  expect(await page.evaluate(() => _sfcImportAgg().find(x => x.code === 'MK-999')).then(x => [x.sku, Number(x.factor)])).toEqual(['B', 2]);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(errors).toEqual([]);
});

test('server: สิทธิ์ — เซลส์แก้/อ่านนอกขอบเขตไม่ได้', async () => {
  // ร้านค้าเขียนยอด Makro / ลูกค้าของคนอื่น
  // PUT /lines ตอบ 200 เสมอแต่รายงานผลรายแถว: ต้องไม่บันทึก
  const denied = async row => { const r = await api('/lines', 'PUT', { ym, rows: [row] }, 'E2E_S1'); return [r.data.saved, r.data.results[0].ok]; };
  expect(await denied({ plan_key: 'C:Makro', sku: 'B', kind: 'base', qty: 1 })).toEqual([0, false]);
  expect(await denied({ plan_key: 'K:K2', sku: 'A', kind: 'base', qty: 1 })).toEqual([0, false]);
  expect(await denied({ plan_key: 'T:', sku: 'A', kind: 'base', qty: 1 })).toEqual([0, false]);
  expect((await api(`/unit?ym=${ym}&key=K:K2`, 'GET', null, 'E2E_S1')).status).toBe(403);
  // item-map ของห้างคนอื่น
  expect((await api('/item-map?key=C:Makro', 'GET', null, 'E2E_S1')).status).toBe(403);
  expect((await api('/item-map', 'PUT', { key: 'C:Makro', rows: [{ ext_code: 'X', sku: 'A', factor: 1 }] }, 'E2E_S1')).status).toBe(403);
  // รายงานความแม่นยำ / ล็อกงวด / ประเภทสินค้า เป็นของ planner/หัวหน้า
  expect((await api(`/accuracy?ym=${lf}`, 'GET', null, 'E2E_S1')).status).toBe(403);
  expect((await api('/period', 'PUT', { ym, status: 'locked' }, 'E2E_S1')).status).toBe(403);
  expect((await api('/sku-class/auto', 'POST', {}, 'E2E_S1')).status).toBe(403);
  // แก้แถวของคนอื่นผ่าน id ตรง ๆ
  const mk = db.prepare("SELECT id FROM fc_lines WHERE ym=? AND plan_key='C:Makro' LIMIT 1").get(ym);
  expect((await api(`/lines/${mk.id}/alloc`, 'PUT', { reset: true }, 'E2E_S1')).status).toBe(403);
  expect((await api(`/lines/${mk.id}`, 'GET', null, 'E2E_S1')).status).toBe(403);
  // แถวโปรต้องอ้างใบเคาะที่มีจริง (promo_ref ถูกใช้ในหน้าเว็บ) — กันฝังสคริปต์ผ่านเลขใบเคาะปลอม
  const bogus = await api('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', kind: 'promo', promo_ref: "x');window.__xss=1;//", qty: 1 }] }, 'E2E_M1');
  expect(bogus.data.saved).toBe(0);
  expect(bogus.data.results[0].error).toContain('ไม่พบใบเคาะ');
  // K:<สาขา> ของเครือที่วางแผนระดับ corporate ใช้เป็นหน่วยแยกไม่ได้ (กันนับซ้ำกับ C:Makro)
  const kb = await api('/lines', 'PUT', { ym, rows: [{ plan_key: 'K:MK1', sku: 'B', kind: 'base', qty: 5 }] }, 'E2E_M1');
  expect(kb.data.saved).toBe(0);
  // แก้ครึ่งสัปดาห์เกินยอดเดือน → แจ้ง error ไม่ทิ้งค่าที่แก้เงียบ ๆ
  const own = db.prepare("SELECT id, qty FROM fc_lines WHERE ym=? AND plan_key='K:K1' AND kind='base' LIMIT 1").get(ym);
  const b0 = db.prepare('SELECT bucket FROM fc_alloc WHERE line_id=? ORDER BY date_from LIMIT 1').get(own.id).bucket;
  const over = await api(`/lines/${own.id}/alloc`, 'PUT', { manual: { [b0]: own.qty + 50 } }, 'E2E_S1');
  expect(over.status).toBe(400);
  expect(db.prepare('SELECT SUM(qty) s FROM fc_alloc WHERE line_id=?').get(own.id).s).toBe(own.qty);
  // ไม่มี token
  expect((await fetch(`${BASE}/api/fc/workspace?ym=${ym}`)).status).toBe(401);
});

test('หัวหน้า: แท็บความแม่นยำ เทียบยอดกรอกกับขายจริง', async ({ page }) => {
  const put = await api('/lines', 'PUT', { ym: lf, rows: [{ plan_key: 'K:K1', sku: 'D', kind: 'base', qty: 120 }] }, 'E2E_S1');
  expect(put.data.saved).toBe(1);
  const errors = await login(page, 'E2E_SM');
  await page.evaluate(m => { const S = _sfcState(); S.tab = 'accuracy'; S.accYm = m; pgSalesFc(); }, lf);
  await page.waitForSelector('#sfc-body table');
  const txt = await page.locator('#sfc-body').innerText();
  expect(txt).toContain('120');
  expect(txt).toContain('100');
  expect(txt).toMatch(/20(\.00)?%/);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(errors).toEqual([]);
});

test('Planner: แท็บสินค้าร่วมเห็นยอดที่ sales กรอกเป็นข้อมูลอ้างอิง และยอดสุดท้ายใช้ของ planner', async ({ page }) => {
  // ร้านค้ากรอก A (สินค้าร่วม) 70 เป็นข้อมูลอ้างอิง
  expect((await api('/lines', 'PUT', { ym, rows: [{ plan_key: 'K:K1', sku: 'A', kind: 'base', qty: 70 }] }, 'E2E_S1')).data.saved).toBe(1);
  const errors = await login(page, 'E2E_PL');
  await page.evaluate(() => { _sfcState().tab = 'shared'; pgSalesFc(); });
  await page.waitForFunction(() => _sfcState().sd?.rows?.length);
  const ref = await page.evaluate(() => _sfcState().sd.rows.find(r => r.sku === 'A'));
  expect(ref).toBeTruthy();
  expect(JSON.stringify(ref)).toContain('70');
  // กดตัวเลข "Sales กรอก" → เห็นลูกค้า ผู้กรอก และรหัสเซลส์
  await page.locator('#sfc-body tr[data-sku="A"] .sfc-lnk').first().click();
  const det = page.locator('tr.sfc-det[data-det="A"] .sfc-bt');
  await expect(det).toContainText('ร้านเจ๊');
  await expect(det).toContainText('E2E_S1');
  await expect(det).toContainText('500');
  // หัวตารางกึ่งกลาง + มีเส้นตาราง
  const st = await page.evaluate(() => { const th = document.querySelector('#sfc-body .sfc-t th.r'), td = document.querySelector('#sfc-body .sfc-t td'); return [getComputedStyle(th).textAlign, getComputedStyle(td).borderRightWidth]; });
  expect(st).toEqual(['center', '1px']);
  // ก่อน planner สรุป: v_fc_final ไม่นับยอด sales ของสินค้าร่วม
  const fin0 = db.prepare("SELECT COALESCE(SUM(qty),0) s FROM v_fc_final WHERE sku='A' AND ym=?").get(ym).s;
  expect(fin0).toBe(0);
  expect((await api('/lines', 'PUT', { ym, rows: [{ plan_key: 'T:', sku: 'A', kind: 'base', qty: 400 }] }, 'E2E_PL')).data.saved).toBe(1);
  const fin1 = db.prepare("SELECT COALESCE(SUM(qty),0) s FROM v_fc_final WHERE sku='A' AND ym=?").get(ym).s;
  expect(fin1).toBe(400);
  // Gantt สั่งผลิต: คอลัมน์ FC มาจากยอดสุดท้าย (เดิม fcAll ไม่ได้ประกาศ → ReferenceError เมื่อมีใบสั่งผลิต)
  const gantt = await page.evaluate(() => {
    const d = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
    window._fcFinal = [{ sku: 'A', qty: 33, date_from: d, date_to: d }];
    return ppRenderGantt([{ sku: 'A', skuName: 'ไส้กรอกรวม', qty: 10, planDate: d, status: 'planned' }], [{ key: d, lbl: 'วันนี้', from: d, to: d }], 'day');
  });
  expect(gantt).toContain('FC:33');
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(errors).toEqual([]);
});

test('ใบเคาะอนุมัติแล้ว → แถวโปรเข้า Forecast เอง (ส่วนเพิ่ม), แก้เองแล้วขึ้นชิปรับยอดใบเคาะ, หน้าใบเคาะแสดงสรุป', async ({ page }) => {
  const no = 'E2E-PROMO-1';
  db.prepare("INSERT INTO promo_draft_headers(draft_no,doc_no,promo_name,start_date,due_date,status,fc_link,created_by) VALUES(?,?,?,?,?,'approved',1,'E2E_M1')")
    .run(no, 'PC-E2E-1', 'โปรทดสอบ ' + XSS, `${ym}-05`, `${ym}-14`);
  for (const c of ['MK1', 'MK2']) db.prepare("INSERT INTO promo_drafts(id,draft_no,corporate,cust_code,cust_name,sku,sku_name,estimated_qty) VALUES(?,?,'Makro',?,?,'B','ไส้กรอก Makro',900)").run(`${no}-${c}`, no, c, c);
  const s = await api(`/promo-link/${no}/sync`, 'POST', {}, 'E2E_M1');
  expect(s.status).toBe(200);
  expect(s.data.lines).toHaveLength(1);
  const auto = s.data.lines[0];
  expect(auto.src_total).toBe(900);
  expect(auto.qty).toBe(900 - auto.src_normal); // ส่วนเพิ่ม ไม่ใช่ยอดรวม

  const errors = await login(page, 'E2E_M1');
  await page.evaluate(m => { _sfcState().ym = m; }, ym);
  await page.evaluate(() => pgSalesFc());
  await page.waitForSelector('.sfc-unit[data-k="C:Makro"]');
  await openUnit(page, 'C:Makro');
  const rid = `B|promo|${no}`;
  const row = page.locator(`#sfc-grid tr[data-rid="${rid}"]`);
  await expect(row.locator('.sfc-tag.auto')).toHaveText('อัตโนมัติจากใบเคาะ');
  await expect(row.locator('.sfc-q')).toHaveValue(String(auto.qty));
  await expect(row.locator('.sfc-sug').first()).toHaveText(auto.qty.toLocaleString('th-TH'));

  // เซลส์แก้ยอดเอง → ใบเคาะเพิ่มยอด → ไม่ทับ แต่ขึ้นชิปให้กดรับ
  await row.locator('.sfc-q').fill('50');
  await row.locator('.sfc-q').press('Enter');
  await expect.poll(() => db.prepare('SELECT qty, manual_override FROM fc_lines WHERE id = ?').get(auto.id)).toEqual(expect.objectContaining({ qty: 50, manual_override: 1 }));
  db.prepare("UPDATE promo_drafts SET estimated_qty = 1200 WHERE draft_no = ?").run(no);
  expect((await api(`/promo-link/${no}/sync`, 'POST', {}, 'E2E_M1')).status).toBe(200);
  const src = db.prepare('SELECT qty, src_qty FROM fc_lines WHERE id = ?').get(auto.id);
  expect(src.qty).toBe(50);
  expect(src.src_qty).toBe(1200 - auto.src_normal);
  await openUnit(page, 'C:Makro');
  const chip = page.locator(`#sfc-grid tr[data-rid="${rid}"] button.sfc-sug`, { hasText: 'ใช้ยอดนี้' });
  await expect(chip).toContainText(`ใบเคาะ = ${src.src_qty.toLocaleString('th-TH')}`);
  await chip.click();
  await expect.poll(() => db.prepare('SELECT qty, manual_override FROM fc_lines WHERE id = ?').get(auto.id)).toEqual(expect.objectContaining({ qty: src.src_qty, manual_override: 0 }));
  await expect(page.locator(`#sfc-grid tr[data-rid="${rid}"] .sfc-q`)).toHaveValue(String(src.src_qty));

  // หน้าใบเคาะ: ช่องติ๊ก + สรุปที่เข้า Forecast (ยอดรวม / ยอดปกติ / ส่วนเพิ่ม)
  await page.evaluate(n => showPromoDraftModal(n), no);
  await expect(page.locator('#draft-fc-link')).toBeChecked();
  const panel = page.locator('#draft-fc-panel');
  await expect(panel).toContainText('เข้า Forecast แล้ว 1 แถว');
  await expect(panel.locator('tbody tr')).toHaveCount(1);
  await expect(panel.locator('tbody tr td').nth(3)).toHaveText('1,200');
  // ไม่นำเข้า → ถอนแถวออกจาก Forecast
  await panel.getByRole('button', { name: 'ไม่นำเข้า Forecast' }).click();
  await expect(panel).toContainText('ไม่นำยอดใบนี้เข้า Forecast');
  expect(db.prepare("SELECT COUNT(*) n FROM fc_lines WHERE promo_ref = ? AND source = 'promo_doc'").get(no).n).toBe(0);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(errors).toEqual([]);
});
