// ใบเคาะ → Sales Forecast อัตโนมัติ (lib/fcPromoSync.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const cal = require('../lib/fcCalendar');
const fb = require('../lib/fcBaseline');
const sync = require('../lib/fcPromoSync');
const { today, thisYm } = require('../lib/fcWrite');

function setup() {
  const { runMigrations } = require('../db/migrations');
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  fb.clearUnitCache();
  for (const [code, name, slm] of [['K1', 'ร้านเจ๊', '500'], ['MK1', 'Makro สาขา 1', '213'], ['MK2', 'Makro สาขา 2', '213']]) {
    db.prepare('INSERT INTO customers(code,name,slm_id,is_active) VALUES(?,?,?,1)').run(code, name, slm);
  }
  db.prepare("INSERT INTO customer_profiles(code,name,corporate,exec_channel) VALUES('MK1','Makro สาขา 1','Makro','makro'),('MK2','Makro สาขา 2','Makro','makro')").run();
  for (const c of ['A', 'B']) db.prepare("INSERT INTO products(code,name,unit) VALUES(?,?,'แพค')").run(c, 'สินค้า ' + c);
  const lf = fb.lastFullMonth();
  const ins = db.prepare("INSERT INTO sales_lines_monthly(company,ym,cust_code,slm_code,sku,unit_code,qty,qty_base,amount) VALUES('TSS',?,?,?,?,'',?,?,?)");
  for (const m of [lf, cal.addMonths(lf, -1), cal.addMonths(lf, -2)]) {
    ins.run(m, 'MK1', '213', 'B', 60, 60, 600);
    ins.run(m, 'MK2', '213', 'B', 30, 30, 300);
    ins.run(m, 'MK1', '213', 'A', 30, 30, 300);
    ins.run(m, 'K1', '500', 'A', 100, 100, 1000);
  }
  return db;
}
let seq = 0;
function promo(db, { status = 'approved', link = 1, from, to, lines, creator = 'M1' }) {
  const no = `D${++seq}`;
  db.prepare("INSERT INTO promo_draft_headers(draft_no,doc_no,promo_name,start_date,due_date,status,fc_link,created_by) VALUES(?,?,?,?,?,?,?,?)")
    .run(no, `PC${seq}`, 'โปรทดสอบ', from, to, status, link, creator);
  for (const [cust, sku, est] of lines) {
    db.prepare("INSERT INTO promo_drafts(id,draft_no,corporate,cust_code,sku,estimated_qty) VALUES(?,?,?,?,?,?)").run(`${no}-${cust}-${sku}`, no, cust.startsWith('MK') ? 'Makro' : null, cust, sku, est);
  }
  return no;
}
const linesOf = (db, no) => db.prepare("SELECT * FROM fc_lines WHERE promo_ref = ? AND kind = 'promo' ORDER BY ym, plan_key, sku").all(no);
const allocSum = (db, id) => db.prepare('SELECT ROUND(SUM(qty), 6) s FROM fc_alloc WHERE line_id = ?').get(id).s;
// ยอดปกติที่คาด: เฉลี่ย 3 เดือน × (วันที่ไม่ใช่วันอาทิตย์ในช่วงโปร / วันที่ไม่ใช่วันอาทิตย์ทั้งเดือน) — ไม่มีประวัติรายวัน = น้ำหนัก จ.–ส.
const workDays = (fromD, toD) => {
  let n = 0;
  for (let d = new Date(`${fromD}T00:00:00Z`); d <= new Date(`${toD}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() !== 0) n++;
  return n;
};
const monthEnd = ym => cal.bucketsOfMonth(ym).slice(-1)[0].to;

test('approved promo creates the incremental forecast row (total − normal) once, only in promo half-weeks and promo branches', () => {
  const db = setup();
  const ym = cal.addMonths(thisYm(), 1);
  const from = `${ym}-05`, to = `${ym}-14`;
  // ใบที่ยังรออนุมัติ → ไม่เข้า forecast
  const pend = promo(db, { status: 'pending_approval', from, to, lines: [['MK1', 'B', 500]] });
  sync.syncDoc(db, pend);
  assert.equal(linesOf(db, pend).length, 0);

  const no = promo(db, { from, to, lines: [['MK1', 'B', 500]] }); // เฉพาะสาขา 1 แม้เครือมี 2 สาขา
  const s = sync.syncDoc(db, no);
  const [l] = linesOf(db, no);
  const normal = Math.round(60 * workDays(from, to) / workDays(`${ym}-01`, monthEnd(ym)));
  assert.equal(l.plan_key, 'C:Makro');
  assert.equal(l.source, 'promo_doc');
  assert.equal(l.status, 'submitted');
  assert.equal(l.src_total, 500);
  assert.equal(l.src_normal, normal);
  assert.equal(l.qty, 500 - normal, 'แถวโปร = ส่วนเพิ่ม ไม่ใช่ยอดรวม');
  assert.equal(allocSum(db, l.id), l.qty);
  const keys = cal.keysInRange(ym, from, to);
  assert.ok(db.prepare('SELECT bucket, qty FROM fc_alloc WHERE line_id = ?').all(l.id).every(a => a.qty === 0 || keys.has(a.bucket)));
  assert.deepEqual(db.prepare('SELECT cust_code, share FROM fc_branch_split WHERE line_id = ?').all(l.id).map(r => ({ ...r })), [{ cust_code: 'MK1', share: 1 }]);
  assert.equal(db.prepare('SELECT ROUND(SUM(qty), 6) q FROM v_fc_final WHERE line_id = ?').get(l.id).q, 500 - normal);
  assert.equal(s.items[0].action, 'create');
  assert.ok(db.prepare("SELECT 1 FROM fc_line_history WHERE line_id = ? AND action = 'promo_create' AND by_uid = 'system:promo'").get(l.id));

  // sync ซ้ำ / reconcile = ไม่สร้างซ้ำ ไม่เปลี่ยน
  sync.syncDoc(db, no);
  assert.equal(linesOf(db, no).length, 1);
  assert.equal(sync.reconcile(db).filter(x => x.draft_no === no).length, 0, 'ลายนิ้วมือเดิม = ไม่ sync');
  // แก้ยอดใบเคาะ → reconcile เห็นการเปลี่ยนแปลงเอง
  db.prepare("UPDATE promo_drafts SET estimated_qty = 800 WHERE draft_no = ?").run(no);
  assert.equal(sync.reconcile(db).filter(x => x.draft_no === no).length, 1);
  assert.equal(linesOf(db, no)[0].qty, 800 - normal);
  assert.equal(allocSum(db, linesOf(db, no)[0].id), 800 - normal);
});

test('multi-month and multi-unit promos split by days and by 3-month sales share', () => {
  const db = setup();
  const m1 = cal.addMonths(thisYm(), 1), m2 = cal.addMonths(thisYm(), 2);
  const from = `${m1}-25`, to = `${m2}-04`;
  // A ขายให้ MK1 30/เดือน (หน่วย Makro) และ K1 100/เดือน → แบ่ง 30:100
  const no = promo(db, { from, to, lines: [['MK1', 'A', 1300], ['K1', 'A', 1300]] });
  sync.syncDoc(db, no);
  const ls = linesOf(db, no);
  assert.deepEqual(ls.map(l => [l.ym, l.plan_key]), [[m1, 'C:Makro'], [m1, 'K:K1'], [m2, 'C:Makro'], [m2, 'K:K1']]);
  const totalOf = key => ls.filter(l => l.plan_key === key).reduce((s, l) => s + l.src_total, 0);
  assert.ok(Math.abs(totalOf('C:Makro') - 300) <= 1 && Math.abs(totalOf('K:K1') - 1000) <= 1, 'แบ่งยอดรวมตามสัดส่วนขาย');
  const w1 = workDays(from, monthEnd(m1)), w2 = workDays(`${m2}-01`, to);
  const k1 = ls.filter(l => l.plan_key === 'K:K1');
  assert.ok(Math.abs(k1[0].src_total - 1000 * w1 / (w1 + w2)) <= 1, 'แบ่งเดือนตามวันโปร');
  assert.ok(ls.every(l => l.promo_from >= `${l.ym}-01` && l.promo_to <= monthEnd(l.ym)));
  assert.ok(ls.every(l => Math.abs(l.qty - Math.max(0, l.src_total - l.src_normal)) < 1e-9));
});

test('withdrawal: cancelled / rejected / recalled / unticked / deleted docs and cancelled SKUs; manual edits kept with a warning', () => {
  const db = setup();
  const ym = cal.addMonths(thisYm(), 1);
  const mk = (extra = {}) => promo(db, { from: `${ym}-05`, to: `${ym}-14`, lines: [['MK1', 'A', 400], ['MK1', 'B', 400]], ...extra });
  for (const [col, val] of [['status', 'cancelled'], ['status', 'rejected'], ['status', 'draft'], ['fc_link', 0]]) {
    const no = mk();
    sync.syncDoc(db, no);
    assert.equal(linesOf(db, no).length, 2);
    db.prepare(`UPDATE promo_draft_headers SET ${col} = ? WHERE draft_no = ?`).run(val, no);
    const s = sync.reconcile(db).find(x => x.draft_no === no);
    assert.ok(s && s.reason, `${col}=${val} มีเหตุผลการถอน`);
    assert.equal(linesOf(db, no).length, 0, `${col}=${val} ถอนแถวออก`);
  }
  // ยกเลิกบาง SKU → ถอนเฉพาะ SKU นั้น
  const part = mk();
  sync.syncDoc(db, part);
  db.prepare("UPDATE promo_draft_headers SET cancelled_skus_json = '[\"B\"]' WHERE draft_no = ?").run(part);
  sync.reconcile(db);
  assert.deepEqual(linesOf(db, part).map(l => l.sku), ['A']);
  // ใบถูกลบ แต่เซลส์แก้ยอดเองไว้ → เก็บยอดที่แก้ + ป้ายเตือน
  const del = mk();
  sync.syncDoc(db, del);
  const a = linesOf(db, del).find(l => l.sku === 'A');
  db.prepare('UPDATE fc_lines SET qty = 999, manual_override = 1 WHERE id = ?').run(a.id);
  db.prepare('DELETE FROM promo_drafts WHERE draft_no = ?').run(del);
  db.prepare('DELETE FROM promo_draft_headers WHERE draft_no = ?').run(del);
  sync.reconcile(db);
  const left = linesOf(db, del);
  assert.deepEqual(left.map(l => [l.sku, l.qty]), [['A', 999]]);
  assert.match(left[0].src_note, /ใบเคาะถูกลบ/);
  assert.equal(left[0].src_qty, 0);
});

test('promo below normal sales → increment 0 with a warning; rollback leaves nothing half-written', () => {
  const db = setup();
  const ym = cal.addMonths(thisYm(), 1);
  const low = promo(db, { from: `${ym}-01`, to: monthEnd(ym), lines: [['MK1', 'B', 10]] }); // ปกติ 60/เดือน
  sync.syncDoc(db, low);
  const [l] = linesOf(db, low);
  assert.equal(l.qty, 0);
  assert.match(l.src_note, /ต่ำกว่ายอดขายปกติ/);
  // error กลางทาง (เขียนสัดส่วนสาขาไม่ได้) → ไม่มีแถว/ช่องค้าง
  db.exec("CREATE TRIGGER boom BEFORE INSERT ON fc_branch_split BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const no = promo(db, { from: `${ym}-05`, to: `${ym}-14`, lines: [['MK1', 'B', 500]] });
  assert.throws(() => sync.syncDoc(db, no), /boom/);
  assert.equal(linesOf(db, no).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM fc_promo_sync WHERE draft_no = ?').get(no).n, 0);
  assert.equal(db.isTransaction, false);
});

test('locked current month: only half-weeks not yet started change', () => {
  const db = setup();
  const ym = thisYm(), t = today();
  const no = promo(db, { from: `${ym}-01`, to: monthEnd(ym), lines: [['K1', 'A', 3000]] });
  sync.syncDoc(db, no);
  const [l0] = linesOf(db, no);
  const before = db.prepare('SELECT bucket, date_from, qty FROM fc_alloc WHERE line_id = ?').all(l0.id);
  db.prepare("INSERT INTO fc_periods(ym, status) VALUES(?, 'locked')").run(ym);
  db.prepare("UPDATE promo_drafts SET estimated_qty = 6000 WHERE draft_no = ?").run(no);
  sync.reconcile(db);
  const [l1] = linesOf(db, no);
  const after = db.prepare('SELECT bucket, date_from, qty FROM fc_alloc WHERE line_id = ?').all(l1.id);
  for (const b of before.filter(x => x.date_from <= t)) assert.equal(after.find(x => x.bucket === b.bucket).qty, b.qty, `${b.bucket} ผ่านไปแล้ว ต้องไม่เปลี่ยน`);
  assert.equal(l1.changed_after_lock, 1);
  assert.equal(allocSum(db, l1.id), l1.qty);
  if (before.some(x => x.date_from > t)) assert.ok(l1.qty > l0.qty, 'ช่องที่ยังไม่ถึงรับยอดเพิ่ม');
});

test('API: sales edit sets manual override, sync keeps it, accept-promo restores the doc figure; promo-link permissions', async t => {
  const { buildApp } = require('../app');
  const { createSession } = require('../middleware/auth');
  const db = setup();
  const tokens = {};
  for (const [uid, role, dept, codes] of [['M1', 'sales_officer', 'แผนกขายธุรกิจค้าปลีก', '213'], ['S1', 'sales_officer', 'ฝ่ายขายร้านค้า', '500'], ['PM', 'planning_manager', 'Planning', '']]) {
    db.prepare('INSERT INTO sc_users(uid,name,role,department,position,slm_codes,pwd_hash) VALUES(?,?,?,?,?,?,?)').run(uid, uid, role, dept, 'Sales', codes || null, 'x');
    tokens[uid] = createSession(db, uid).token;
  }
  const server = buildApp(db).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (route, method = 'GET', body, uid = 'M1') => {
    const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${tokens[uid]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  const ym = cal.addMonths(thisYm(), 1);
  const no = promo(db, { from: `${ym}-05`, to: `${ym}-14`, lines: [['MK1', 'B', 500], ['MK2', 'B', 500]] });
  const lk = await call(`/fc/promo-link/${no}/sync`, 'POST');
  assert.equal(lk.status, 200);
  assert.equal(lk.data.lines.length, 1);
  const line = lk.data.lines[0];
  // ค่าแนะนำแถวโปรในหน้ากรอก = ส่วนเพิ่ม
  const unit = await call(`/fc/unit?ym=${ym}&key=${encodeURIComponent('C:Makro')}`);
  const pr = unit.data.rows.find(r => r.kind === 'promo' && r.promo_ref === no);
  assert.equal(pr.promo.est, line.qty);
  assert.equal(pr.promo.doc_total, 500);
  assert.equal(pr.promo.linked, true);
  assert.equal(pr.line.source, 'promo_doc');
  // ลบแถวจากใบเคาะไม่ได้ (ใส่ 0 แทน)
  const delTry = await call('/fc/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', kind: 'promo', promo_ref: no, qty: '' }] });
  assert.match(delTry.data.results[0].error, /มาจากใบเคาะ/);
  // เซลส์แก้ยอด → manual_override · ใบเคาะเปลี่ยน → ไม่ทับ แต่ src_qty ใหม่
  const ed = await call('/fc/lines', 'PUT', { ym, rows: [{ plan_key: 'C:Makro', sku: 'B', kind: 'promo', promo_ref: no, qty: 123 }] });
  assert.equal(ed.data.saved, 1);
  db.prepare("UPDATE promo_drafts SET estimated_qty = 900 WHERE draft_no = ?").run(no);
  await call(`/fc/promo-link/${no}/sync`, 'POST');
  let cur = db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(line.id);
  assert.equal(cur.qty, 123);
  assert.equal(cur.manual_override, 1);
  assert.ok(cur.src_qty > line.qty);
  const acc = await call(`/fc/lines/${line.id}/accept-promo`, 'POST');
  assert.equal(acc.status, 200);
  cur = db.prepare('SELECT * FROM fc_lines WHERE id = ?').get(line.id);
  assert.equal(cur.manual_override, 0);
  assert.equal(cur.qty, cur.src_qty);
  assert.equal(allocSum(db, cur.id), cur.qty);
  // สิทธิ์: เซลส์ที่ไม่เกี่ยวกับใบ ดู/สั่ง sync ไม่ได้ · หัวหน้าฝ่ายวางแผนได้ · accept ของหน่วยที่ไม่เห็น = 403
  assert.equal((await call(`/fc/promo-link/${no}`, 'GET', null, 'S1')).status, 403);
  assert.equal((await call(`/fc/promo-link/${no}/sync`, 'POST', null, 'S1')).status, 403);
  assert.equal((await call(`/fc/promo-link/${no}`, 'GET', null, 'PM')).status, 200);
  assert.equal((await call(`/fc/lines/${line.id}/accept-promo`, 'POST', null, 'S1')).status, 403);
  // hook: แก้ใบผ่าน API ใบเคาะ → sync เอง (ยกเลิก → ถอน)
  db.prepare("UPDATE promo_draft_headers SET status = 'cancelled' WHERE draft_no = ?").run(no);
  await call('/promo_draft_headers/x/recall', 'POST', {}); // คำขอที่ล้ม (404) ต้องไม่ทำอะไร
  assert.equal(linesOf(db, no).length, 1);
  sync.reconcile(db);
  assert.equal(linesOf(db, no).length, 0);
});

test('doc branches with no history for the SKU (while other branches of the chain sell it) → normal 0 + warning to check branches', () => {
  const db = setup();
  const ym = cal.addMonths(thisYm(), 1);
  const no = promo(db, { from: `${ym}-05`, to: `${ym}-14`, lines: [['MK2', 'A', 200]] }); // A ขายที่ MK1 เท่านั้น
  sync.syncDoc(db, no);
  const [l] = linesOf(db, no);
  assert.equal(l.src_normal, 0);
  assert.equal(l.qty, 200);
  assert.match(l.src_note, /สาขาในใบเคาะไม่มียอดขายสินค้านี้/);
  const ok = promo(db, { from: `${ym}-05`, to: `${ym}-14`, lines: [['MK1', 'A', 200]] });
  sync.syncDoc(db, ok);
  assert.equal(linesOf(db, ok)[0].src_note, null);
});
