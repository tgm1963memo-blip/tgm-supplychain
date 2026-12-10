const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const cal = require('../lib/fcCalendar');
const fb = require('../lib/fcBaseline');

// ── ปฏิทิน: จ.–พ. (a) / พฤ.–อา. (b) ตัดขอบเดือน ─────────────────────────────────────────────
test('half-week buckets follow Mon-Wed / Thu-Sun clipped to the month', () => {
  const dec = cal.bucketsOfMonth('2026-12'); // 1 ธ.ค. 2026 = อังคาร
  assert.deepEqual(dec[0], { ...dec[0], key: '2026-12-W1a', from: '2026-12-01', to: '2026-12-02' });
  assert.deepEqual([dec[1].key, dec[1].from, dec[1].to], ['2026-12-W1b', '2026-12-03', '2026-12-06']);
  assert.deepEqual(dec.slice(-1).map(b => [b.key, b.from, b.to])[0], ['2026-12-W5b', '2026-12-31', '2026-12-31']);
  assert.equal(dec.reduce((s, b) => s + b.days.length, 0), 31);
  const nov = cal.bucketsOfMonth('2026-11'); // 1 พ.ย. 2026 = อาทิตย์ → ครึ่งหลังของสัปดาห์แรกมีวันเดียว
  assert.deepEqual([nov[0].key, nov[0].from, nov[0].to], ['2026-11-W1b', '2026-11-01', '2026-11-01']);
  assert.equal(nov[1].key, '2026-11-W2a');
  const feb = cal.bucketsOfMonth('2027-02'); // เริ่มจันทร์ 28 วัน = 4 สัปดาห์เต็ม
  assert.equal(feb.length, 8);
  assert.equal(cal.bucketsOfMonth('2028-02').reduce((s, b) => s + b.days.length, 0), 29);
});

test('splitMonth keeps the month total, respects manual cells, holidays and promo range', () => {
  const r = cal.splitMonth(1000, '2026-12');
  assert.equal(r.error, null);
  assert.equal(r.alloc.reduce((s, a) => s + a.qty, 0), 1000);
  assert.ok(r.alloc.every(a => Number.isInteger(a.qty)));
  // ลูกค้าที่รับของเฉพาะจันทร์ → ทุกช่อง b ได้ 0
  const mon = cal.splitMonth(400, '2026-12', { dowWeights: [0, 5, 0, 0, 0, 0, 0] });
  assert.ok(mon.alloc.filter(a => a.key.endsWith('b')).every(a => a.qty === 0));
  assert.equal(mon.alloc.reduce((s, a) => s + a.qty, 0), 400);
  const m = cal.splitMonth(100, '2026-12', { manual: { '2026-12-W2a': 60 } });
  assert.equal(m.alloc.find(a => a.key === '2026-12-W2a').qty, 60);
  assert.equal(m.alloc.find(a => a.key === '2026-12-W2a').is_manual, 1);
  assert.equal(m.alloc.reduce((s, a) => s + a.qty, 0), 100);
  assert.match(cal.splitMonth(10, '2026-12', { manual: { '2026-12-W2a': 60 } }).error, /เกินยอดเดือน/);
  const hol = cal.splitMonth(90, '2026-12', { holidays: ['2026-12-01', '2026-12-02'] });
  assert.equal(hol.alloc[0].qty, 0, 'ช่องที่เป็นวันหยุดทั้งหมดไม่ได้ยอด');
  const promo = cal.splitMonth(50, '2026-12', { onlyKeys: cal.keysInRange('2026-12', '2026-12-10', '2026-12-16') });
  // 10 ธ.ค. = พฤหัส → เริ่มที่ W2b, 16 ธ.ค. = พุธ → จบที่ W3a
  assert.deepEqual(promo.alloc.filter(a => a.qty > 0).map(a => a.key), ['2026-12-W2b', '2026-12-W3a']);
  assert.equal(cal.splitMonth(12.5, '2026-12').alloc.reduce((s, a) => s + a.qty, 0).toFixed(2), '12.50');
});

test('baseline: avg of 3 full months, seasonality and damped trend', () => {
  const w = fb.windowFor('2027-01', new Date('2026-12-10T00:00:00'));
  assert.deepEqual(w.base, ['2026-09', '2026-10', '2026-11']);
  assert.equal(w.ly, '2026-01');
  const b = fb.baselineOf({ '2026-09': 100, '2026-10': 100, '2026-11': 100, '2025-09': 100, '2025-10': 100, '2025-11': 100, '2026-01': 120 }, w);
  assert.equal(b.avg3, 100);
  assert.equal(b.si, 1.2);
  assert.equal(b.suggest, 120);
  assert.equal(fb.baselineOf({ '2026-11': 50 }, w).m1, 50);
});

// ── API ───────────────────────────────────────────────────────────────────────────────────
test('forecast API: scope, corporate split, shared SKU final = planner, submit/lock rules', async t => {
  const { buildApp } = require('../app');
  const { createSession } = require('../middleware/auth');
  const { runMigrations } = require('../db/migrations');
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  fb.clearUnitCache();
  const tokens = {};
  for (const [uid, role, dept, codes] of [
    ['S1', 'sales_officer', 'ฝ่ายขายร้านค้า', '500'],
    ['M1', 'sales_officer', 'แผนกขายธุรกิจค้าปลีก', '213'],
    ['SM', 'sales_manager', 'ฝ่ายขายร้านค้า', '500'],
    ['P1', 'planning_officer', 'Planning', ''],
    ['PM', 'planning_manager', 'Planning', ''],
  ]) {
    db.prepare('INSERT INTO sc_users(uid,name,role,department,position,slm_codes,pwd_hash) VALUES(?,?,?,?,?,?,?)').run(uid, uid, role, dept, role === 'sales_manager' ? 'Sales Manager' : 'Sales', codes || null, 'x');
    tokens[uid] = createSession(db, uid).token;
  }
  for (const [code, name, slm] of [['K1', 'ร้านเจ๊', '500'], ['MK1', 'Makro สาขา 1', '213'], ['MK2', 'Makro สาขา 2', '213']]) {
    db.prepare('INSERT INTO customers(code,name,slm_id,is_active) VALUES(?,?,?,1)').run(code, name, slm);
  }
  db.prepare("INSERT INTO customer_profiles(code,name,corporate,exec_channel) VALUES('MK1','Makro สาขา 1','Makro','makro'),('MK2','Makro สาขา 2','Makro','makro')").run();
  for (const [code, name] of [['A', 'ไส้กรอกรวม'], ['B', 'ไส้กรอก Makro']]) db.prepare("INSERT INTO products(code,name,unit) VALUES(?,?,'แพค')").run(code, name);
  const lf = fb.lastFullMonth(), ym = cal.addMonths(fb.ymOf(), 1);
  const ins = db.prepare("INSERT INTO sales_lines_monthly(company,ym,cust_code,slm_code,sku,unit_code,qty,qty_base,amount) VALUES('TSS',?,?,?,?,'',?,?,?)");
  for (const m of [lf, cal.addMonths(lf, -1), cal.addMonths(lf, -2)]) {
    ins.run(m, 'K1', '500', 'A', 100, 100, 1000);
    ins.run(m, 'MK1', '213', 'A', 100, 100, 1000);
    ins.run(m, 'MK1', '213', 'B', 60, 60, 600);
    ins.run(m, 'MK2', '213', 'B', 30, 30, 300);
  }

  const server = buildApp(db).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/fc`;
  const call = async (route, method = 'GET', body, uid = 'P1') => {
    const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${tokens[uid]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };

  // เครือหมวดอื่น (ไม่ใช่ห้าง) = รายสาขาเป็นค่าเริ่มต้น → planner_manager เปิดเป็น corporate ได้
  db.prepare("INSERT INTO customer_profiles(code,name,corporate,exec_channel) VALUES('R1','ร้านอาหาร 1','เครือร้านอาหาร','general'),('R2','ร้านอาหาร 2','เครือร้านอาหาร','general')").run();
  fb.clearUnitCache();
  let cl = (await call('/corp-level')).data;
  assert.equal(cl.find(g => g.corp === 'Makro').level, 'corporate');
  assert.equal(cl.find(g => g.corp === 'เครือร้านอาหาร').level, 'customer');
  assert.equal((await call('/corp-level', 'PUT', { corp: 'เครือร้านอาหาร', level: 'corporate' }, 'P1')).status, 403);
  assert.equal((await call('/corp-level', 'PUT', { corp: 'เครือร้านอาหาร', level: 'corporate' }, 'PM')).status, 200);
  cl = (await call('/corp-level')).data;
  assert.equal(cl.find(g => g.corp === 'เครือร้านอาหาร').level, 'corporate');
  await call('/corp-level', 'PUT', { corp: 'เครือร้านอาหาร', level: 'default' }, 'PM');

  // ประเภทสินค้าอัตโนมัติ: A ขายหลายหน่วย = ร่วม, B ขายเฉพาะ Makro = เฉพาะห้าง
  const auto = await call('/sku-class/auto', 'POST', {});
  assert.equal(auto.status, 200);
  const cls = Object.fromEntries((await call('/sku-class')).data.map(c => [c.sku, c]));
  assert.equal(cls.A.class, 'shared');
  assert.equal(cls.B.class, 'mt_specific');
  assert.equal(cls.B.plan_key, 'C:Makro');

  // หน่วยวางแผนที่เห็น: ร้านค้าเห็นแค่ K1, ห้างเห็น Makro (corporate)
  const keys = async uid => (await call(`/units?ym=${ym}`, 'GET', undefined, uid)).data.units.map(u => u.plan_key).sort();
  assert.deepEqual(await keys('S1'), ['K:K1']);
  assert.deepEqual(await keys('M1'), ['C:Makro']);

  const unit = (await call(`/unit?ym=${ym}&key=${encodeURIComponent('C:Makro')}`, 'GET', undefined, 'M1')).data;
  const rowB = unit.rows.find(r => r.sku === 'B' && r.kind === 'base');
  assert.equal(rowB.baseline.avg3, 90);
  assert.equal(rowB.class, 'mt_specific');
  assert.equal((await call(`/unit?ym=${ym}&key=${encodeURIComponent('C:Makro')}`, 'GET', undefined, 'S1')).status, 403);

  // ห้างกรอก Makro → กระจายสาขาตามยอด 60:30
  let r = await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', qty: 90, base_avg3: 90 }] }, 'M1');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const lineB = r.data.results[0].id;
  const shares = Object.fromEntries(db.prepare('SELECT cust_code, share FROM fc_branch_split WHERE line_id = ?').all(lineB).map(s => [s.cust_code, s.share]));
  assert.ok(Math.abs(shares.MK1 - 2 / 3) < 1e-9 && Math.abs(shares.MK2 - 1 / 3) < 1e-9);
  assert.equal(db.prepare('SELECT SUM(qty) s FROM fc_alloc WHERE line_id = ?').get(lineB).s, 90);

  // กันเขียนทับ: เซลส์สองคนเปิดตารางพร้อมกัน — คนที่สองส่ง updated_at เก่า → ถูกปฏิเสธ ยอดไม่เปลี่ยน
  const seen = r.data.results[0].updated_at;
  assert.ok(seen);
  r = await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', qty: 95, expect_updated_at: seen }] }, 'M1');
  assert.equal(r.data.results[0].ok, true);
  r = await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', qty: 1, expect_updated_at: seen }] }, 'M1');
  assert.equal(r.data.results[0].ok, false);
  assert.equal(r.data.results[0].conflict, true);
  r = await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', qty: 1, expect_updated_at: null }] }, 'M1'); // คิดว่ายังไม่มีแถว แต่มีแล้ว
  assert.equal(r.data.results[0].conflict, true);
  assert.equal(db.prepare('SELECT qty FROM fc_lines WHERE id = ?').get(lineB).qty, 95);
  await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', qty: 90 }] }, 'M1');

  // เปลี่ยน Makro เป็นรายสาขาไม่ได้ขณะมี forecast ค้าง (กันยอดนับซ้ำ)
  r = await call('/corp-level', 'PUT', { corp: 'Makro', level: 'branch' }, 'PM');
  assert.equal(r.status, 409);
  assert.equal((await call('/corp-level')).data.find(g => g.corp === 'Makro').level, 'corporate');

  // ร้านค้ากรอก Makro ไม่ได้ · กรอกยอดรวมไม่ได้ · ห้ามรหัสสินค้าที่ไม่มี
  r = await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', qty: 5 }, { plan_key: 'T:', sku: 'A', qty: 5 }, { plan_key: 'K:K1', sku: 'ZZZ', qty: 5 }] }, 'S1');
  assert.equal(r.data.failed, 3);
  assert.deepEqual(r.data.results.map(x => x.ok), [false, false, false]);

  // สินค้าร่วม A: sales กรอก 100 (อ้างอิง) + planner สรุป 500 → ยอดสุดท้ายของ A = 500
  assert.equal((await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'K:K1', sku: 'A', qty: 300, base_avg3: 100 }] }, 'S1')).status, 200);
  assert.equal((await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'T:', sku: 'A', qty: 500 }] }, 'P1')).status, 200);
  const shared = (await call(`/shared?ym=${ym}`)).data.rows.find(x => x.sku === 'A');
  assert.equal(shared.sales_ref.qty, 300);
  assert.equal(shared.line.qty, 500);
  assert.equal((await call(`/shared?ym=${ym}`, 'GET', undefined, 'S1')).status, 403);
  const fin = Object.fromEntries(db.prepare('SELECT sku, SUM(qty) q FROM v_fc_final WHERE ym = ? GROUP BY sku').all(ym).map(x => [x.sku, Math.round(x.q * 1e6) / 1e6]));
  assert.deepEqual(fin, { A: 500, B: 90 });
  const cons = (await call(`/consolidated?ym=${ym}&grain=month`)).data.rows;
  assert.equal(cons.find(x => x.sku === 'A').planner, 500);
  assert.equal(cons.find(x => x.sku === 'B').sales_mt, 90);
  // ยอดสุดท้ายให้ Stock & Planning: ราย SKU × ครึ่งสัปดาห์ ผลรวมเท่ายอดเดือน · ผู้ใช้ทุก role อ่านได้ · จำกัดช่วง
  const fin2 = (await call(`/final?from=${ym}&to=${ym}`, 'GET', undefined, 'S1')).data;
  const sumOf = sku => Math.round(fin2.rows.filter(x => x.sku === sku).reduce((t, x) => t + x.qty, 0) * 100) / 100;
  assert.equal(sumOf('A'), 500);
  assert.equal(sumOf('B'), 90);
  assert.ok(fin2.rows.every(x => x.date_from && x.date_to && x.bucket.startsWith(ym)));
  assert.equal((await call(`/final?from=${ym}&to=${cal.addMonths(ym, 12)}`)).status, 400);
  // จับคู่รหัสในไฟล์ของห้าง: เก็บต่อเครือ · ร้านค้าแก้ของ Makro ไม่ได้ · รหัสสินค้าต้องมีจริง · sku ว่าง = ลบ
  let im = await call('/item-map', 'PUT', { key: 'C:Makro', rows: [{ ext_code: 'MK-001', sku: 'B', factor: 12, ext_name: 'ไส้กรอก ชิ้น' }] }, 'M1');
  assert.equal(im.status, 200, JSON.stringify(im.data));
  assert.equal(im.data.map_key, 'C:Makro');
  assert.equal((await call('/item-map', 'PUT', { key: 'C:Makro', rows: [{ ext_code: 'X', sku: 'B' }] }, 'S1')).status, 403);
  assert.equal((await call('/item-map', 'PUT', { key: 'C:Makro', rows: [{ ext_code: 'X', sku: 'NOPE' }] }, 'M1')).status, 400);
  im = (await call('/item-map?key=C:Makro', 'GET', undefined, 'M1')).data;
  assert.deepEqual(im.rows.map(r => [r.ext_code, r.sku, r.factor]), [['MK-001', 'B', 12]]);
  await call('/item-map', 'PUT', { key: 'C:Makro', rows: [{ ext_code: 'MK-001', sku: '' }] }, 'M1');
  assert.equal((await call('/item-map?key=C:Makro', 'GET', undefined, 'M1')).data.rows.length, 0);

  // rolling: กรอกยอดเดือนถัดไปของ K1 แล้ว /unit?ahead=1 เห็นในแถวเดียวกัน
  const ym2 = cal.addMonths(ym, 1);
  assert.equal((await call('/lines', 'PUT', { ym: ym2, rows: [{ plan_key: 'K:K1', sku: 'A', qty: 120 }] }, 'S1')).data.saved, 1);
  const ah = (await call(`/unit?ym=${ym}&key=K:K1&ahead=1`, 'GET', undefined, 'S1')).data;
  assert.deepEqual(ah.ahead_yms, [ym2, cal.addMonths(ym, 2)]);
  assert.equal(ah.rows.find(x => x.sku === 'A' && x.kind === 'base').ahead[ym2].qty, 120);

  // ส่ง: K1/A = 300 vs เฉลี่ย 100 → ต้องมีเหตุผล
  r = await call('/submit', 'POST', { ym }, 'S1');
  assert.equal(r.status, 422);
  await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'K:K1', sku: 'A', qty: 300, reason: 'โปร' }] }, 'S1');
  assert.equal((await call('/submit', 'POST', { ym }, 'S1')).data.submitted, 1);
  // อนุมัติ: หัวหน้าฝ่ายขายอนุมัติแถวลูกค้าได้ · sales ทั่วไปไม่ได้
  const idA = db.prepare("SELECT id FROM fc_lines WHERE plan_key = 'K:K1'").get().id;
  assert.equal((await call('/approve', 'POST', { ids: [idA] }, 'S1')).data.changed, 0);
  assert.equal((await call('/approve', 'POST', { ids: [idA] }, 'SM')).data.changed, 1);
  r = await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'K:K1', sku: 'A', qty: 1 }] }, 'S1');
  assert.match(r.data.results[0].error, /อนุมัติแล้ว/);

  // แก้ครึ่งสัปดาห์เอง: ช่องที่แก้คงไว้ ผลรวมยังเท่ายอดเดือน
  const firstKey = cal.bucketsOfMonth(ym)[0].key;
  r = await call(`/lines/${lineB}/alloc`, 'PUT', { manual: { [firstKey]: 50 } }, 'M1');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.alloc.find(a => a.key === firstKey).qty, 50);
  assert.equal(r.data.alloc.reduce((s, a) => s + a.qty, 0), 90);

  // ล็อกงวด: sales แก้ยอดเดือนไม่ได้ · planner ทั่วไปล็อกไม่ได้
  assert.equal((await call('/period', 'PUT', { ym, status: 'locked' }, 'P1')).status, 403);
  assert.equal((await call('/period', 'PUT', { ym, status: 'locked' }, 'PM')).status, 200);
  r = await call('/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', qty: 10 }] }, 'M1');
  assert.match(r.data.results[0].error, /ล็อก/);
  // ปรับครึ่งสัปดาห์ที่ยังไม่ถึง (เดือนหน้า = ยังไม่ถึงทั้งเดือน) → ยอดเดือนเปลี่ยนตาม + ป้ายเปลี่ยนหลังล็อก
  r = await call(`/lines/${lineB}/alloc`, 'PUT', { manual: { [firstKey]: 70 } }, 'M1');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.line.qty, 110);
  assert.equal(r.data.line.changed_after_lock, 1);
  assert.ok((await call(`/lines/${lineB}/history`, 'GET', undefined, 'M1')).data.some(h => h.action === 'alloc_after_lock'));
  // อ่านแถวของลูกค้าที่ไม่ได้ดูแลไม่ได้ · planner อ่านได้
  assert.equal((await call(`/lines/${lineB}`, 'GET', undefined, 'S1')).status, 403);
  assert.equal((await call(`/lines/${lineB}/history`, 'GET', undefined, 'S1')).status, 403);
  assert.equal((await call(`/lines/${lineB}`, 'GET', undefined, 'P1')).data.alloc.length, cal.bucketsOfMonth(ym).length);

  // ความแม่นยำ: เดือนที่ผ่านไป · K1/A forecast 120 vs ขายจริง 100 → WAPE 20%, bias +20%
  db.exec('DELETE FROM fc_periods WHERE ym = ' + JSON.stringify(lf).replace(/"/g, "'"));
  const insD = db.prepare("INSERT INTO sales_lines_daily(company,d,cust_code,slm_code,sku,unit_code,qty,qty_base,amount) VALUES('TSS',?,?,?,?,'',?,?,?)");
  const bks = cal.bucketsOfMonth(lf);
  insD.run(bks[0].from, 'K1', '500', 'A', 60, 60, 600);
  insD.run(bks[bks.length - 1].from, 'K1', '500', 'A', 40, 40, 400);
  assert.equal((await call('/lines', 'PUT', { ym: lf, rows: [{ plan_key: 'K:K1', sku: 'A', qty: 120 }] }, 'S1')).data.saved, 1);
  assert.equal((await call(`/accuracy?ym=${lf}`, 'GET', undefined, 'S1')).status, 403);
  const acc = (await call(`/accuracy?ym=${lf}`, 'GET', undefined, 'SM')).data;
  const accRow = acc.rows.find(x => x.plan_key === 'K:K1' && x.sku === 'A');
  assert.equal(accRow.forecast, 120);
  assert.equal(accRow.actual, 100);
  const accP = acc.people.find(p => p.uid === 'S1');
  assert.equal(accP.wape, 20);
  assert.equal(accP.bias, 20);
  assert.ok(accP.wape_half >= accP.wape);

  // ล้มกลางการส่ง → rollback ทั้งชุด และไม่ทิ้ง transaction ค้างใน connection ที่ใช้ร่วมกัน
  db.exec("CREATE TRIGGER fc_fail_submit BEFORE INSERT ON fc_line_history WHEN NEW.action = 'submit' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  r = await call('/submit', 'POST', { ym, plan_key: 'T:' }, 'P1');
  assert.equal(r.status, 500);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare("SELECT status FROM fc_lines WHERE plan_key = 'T:'").get().status, 'draft');
  db.exec('DROP TRIGGER fc_fail_submit');
  assert.equal((await call('/submit', 'POST', { ym, plan_key: 'T:' }, 'P1')).data.submitted, 1);
});
