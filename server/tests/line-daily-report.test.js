const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { runMigrations } = require('../db/migrations');
const { buildDailyReport, dailyRange, splitByMonth, shortRange } = require('../lib/dailySalesReport');
const mgs = require('../lib/masterGroupSales');
const sched = require('../lib/lineReportScheduler');
const { activeTargets } = require('../lib/lineWeeklyReport');

const quiet = { log() {}, error() {}, warn() {} };
function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  return db;
}
// รหัสจริงจากมาสเตอร์ไฟล์ตามประเภท/กลุ่ม (ไม่ผูกกับรหัสใดรหัสหนึ่ง)
const master = mgs.loadMaster();
const codeOf = (type, group) => {
  const c = [...master.groups.keys()].find((k) => mgs.clean(master.types.get(k)) === type && mgs.clean(master.groups.get(k)) === group);
  assert.ok(c, `${type}|${group} ต้องมีในมาสเตอร์`);
  return c;
};

test('ช่วงวันที่รายวัน: อังคาร–ศุกร์ = วันนั้น, จันทร์ = เสาร์–จันทร์', () => {
  assert.deepEqual(dailyRange(new Date(2026, 11, 15)), { from: '2026-12-15', to: '2026-12-15' });
  assert.deepEqual(dailyRange(new Date(2026, 11, 14)), { from: '2026-12-12', to: '2026-12-14' });
  assert.deepEqual(dailyRange(new Date(2026, 11, 13)), { from: '2026-12-12', to: '2026-12-13' });
  assert.equal(shortRange('2026-12-12', '2026-12-14'), '12-14/12/69');
  assert.equal(shortRange('2026-12-01', '2026-12-01'), '1/12/69');
});

test('เสาร์–จันทร์คร่อมเดือน/ปี แยกเป็นเดือนละส่วน', () => {
  assert.deepEqual(splitByMonth('2027-01-30', '2027-02-01'), [{ from: '2027-01-30', to: '2027-01-31' }, { from: '2027-02-01', to: '2027-02-01' }]);
  assert.deepEqual(splitByMonth('2028-12-30', '2029-01-01'), [{ from: '2028-12-30', to: '2028-12-31' }, { from: '2029-01-01', to: '2029-01-01' }]);
});

test('จัดกลุ่มตามมาสเตอร์: รวม CONSI + IT/IV, ไม่นับ พนักงาน / TGM / โลตัส TSS / Bplus, รหัสใหม่ไปร้านค้าทั่วไป', () => {
  const db = freshDb();
  const sale = (co, d, code, amt) => db.prepare('INSERT INTO invoice_sales_daily (company, d, cust_code, slm_code, amount, invoice_count) VALUES (?,?,?,?,?,1)').run(co, d, code, '', amt);
  const D = '2026-12-15';
  const makro = codeOf('ขายขาด', 'Makro TSS'), tops = codeOf('ฝากขาย', 'Tops (ยอดสั่ง)'), online = codeOf('ร้านค้าทั่วไป', 'Online');
  const lotus = codeOf('ฝากขาย/ใบกำกับ', 'โลตัส TSS'), cpall = codeOf('ขายขาด', 'ซีพี ออลล์ จำกัด (มหาชน)');
  sale('TSS', D, makro, 1000); sale('TSS', D, cpall, 50); sale('CONSI', D, tops, 200); sale('TSS', D, online, 300);
  sale('TSS', D, lotus, 9999); sale('TSS', D, codeOf('ค่าใส้กรอก', 'พนักงาน'), 9999); sale('TSS', D, codeOf('อื่น', 'TGM'), 9999);
  sale('BP-TGM', D, 'ALS-01-KG', 9999); sale('TSS', D, 'NEW-CODE-1', 7);
  sale('TSS', '2026-12-01', makro, 100); sale('TSS', '2026-12-01', lotus, 9999); sale('TSS', '2026-11-30', makro, 5555);
  const head = db.prepare("INSERT INTO invoice_heads (doc_num, doc_date, cust_code, slm_code, so_num, total, rectyp, company) VALUES (?,?,?,'','',?,'3','TSS')");
  head.run('IT6900001', D, online, 30); head.run('IV6900001', D, online, 5); head.run('AB6900001', D, online, 777);
  const rep = buildDailyReport(db, { from: D, to: D });
  const p = rep.parts[0];
  const row = (t, g) => p.sections.find((s) => s.title === t)?.rows.find((r) => r.label === g)?.amount;
  assert.equal(row('ขายขาด', 'Makro TSS'), 1000);
  assert.equal(row('ขายขาด', 'ซีพี ออลล์ จำกัด (มหาชน)'), 50);
  assert.equal(row('ฝากขาย', 'Tops (ยอดสั่ง)'), 200);
  assert.equal(row('ร้านค้าทั่วไป', 'Online'), 335);
  assert.equal(row('ร้านค้าทั่วไป', 'ร้านค้าทั่วไป'), 7);
  assert.equal(p.sections.find((s) => s.title === 'ฝากขาย/ใบกำกับ'), undefined);
  assert.equal(p.day_total, 1592);
  assert.equal(p.mtd_total, 1692);
  assert.deepEqual(p.unknown.map((u) => u.code), ['NEW-CODE-1']);
  assert.equal(buildDailyReport(db, { from: '2026-12-10', to: '2026-12-10' }).empty, true);
});

test('ตารางส่ง: ตั้งต้นจาก .env, ถึงเวลาเฉพาะวันที่เลือก, ส่งวันละครั้ง, ตามหลังได้ไม่เกิน 60 นาที', () => {
  const db = freshDb();
  sched.ensureSchedules(db, { WEEKLY_LINE_REPORT_ENABLED: '1', WEEKLY_LINE_REPORT_CRON: '45 7 * * 1' }, new Date(2026, 11, 13, 6, 0));
  const get = (r) => sched.listSchedules(db).find((s) => s.report === r);
  assert.equal(get('weekly').time, '07:45'); assert.equal(get('weekly').enabled, 1);
  const d = get('daily');
  assert.equal(sched.isDue(d, new Date(2026, 11, 15, 9, 59)), false);
  assert.equal(sched.isDue(d, new Date(2026, 11, 15, 10, 0)), true);
  assert.equal(sched.isDue(d, new Date(2026, 11, 15, 11, 0)), true);
  assert.equal(sched.isDue(d, new Date(2026, 11, 15, 11, 1)), false);
  assert.equal(sched.isDue(d, new Date(2026, 11, 12, 10, 0)), false); // เสาร์
  // แก้เวลาให้ผ่านไปแล้ว = ไม่ส่งทันที เริ่มรอบถัดไป
  sched.updateSchedule(db, 'daily', { time: '09:30', days: [1, 2] }, 'U1', new Date(2026, 11, 15, 9, 45));
  assert.equal(sched.isDue(get('daily'), new Date(2026, 11, 15, 9, 46)), false);
  assert.equal(sched.isDue(get('daily'), new Date(2026, 11, 21, 9, 30)), true);
  assert.throws(() => sched.updateSchedule(db, 'daily', { time: '25:00' }), /HH:MM/);
  assert.throws(() => sched.updateSchedule(db, 'daily', { days: [] }), /อย่างน้อย/);
  assert.throws(() => sched.updateSchedule(db, 'nope', {}), /ไม่พบ/);
});

test('เปิดใช้ครั้งแรกหลัง cron เดิมส่งไปแล้ววันนี้ ต้องไม่ส่งซ้ำ', () => {
  const db = freshDb();
  const now = new Date(2026, 11, 14, 8, 50);
  sched.ensureSchedules(db, { WEEKLY_LINE_REPORT_ENABLED: '1' }, now);
  assert.equal(sched.isDue(sched.listSchedules(db).find((s) => s.report === 'weekly'), now), false);
});

test('ส่งเฉพาะกลุ่มที่ติ๊กรายงานนั้น และไม่ส่งซ้ำในวันเดียวกัน', async () => {
  const db = freshDb();
  const add = db.prepare('INSERT INTO line_targets (target_id, name, active, daily_active, left_at) VALUES (?,?,?,?,?)');
  add.run('W', 'w', 1, 0, null); add.run('D', 'd', 0, 1, null); add.run('X', 'x', 1, 1, '2026-12-01');
  assert.deepEqual(activeTargets(db, 'weekly'), ['W']);
  assert.deepEqual(activeTargets(db, 'daily'), ['D']);
  sched.ensureSchedules(db, {}, new Date(2026, 11, 14, 6, 0));
  db.prepare("INSERT INTO invoice_sales_daily (company, d, cust_code, slm_code, amount, invoice_count) VALUES ('TSS','2026-12-15','C1','',10,1)").run();
  const sent = []; let synced = 0;
  const sender = { activeTargets, recordFailure() { throw new Error('ไม่ควรล้ม'); }, async sendReport(_db, o) { sent.push(o); return { from: o.from, to: o.to, results: [] }; } };
  const opts = { now: new Date(2026, 11, 15, 10, 0), sender, log: quiet, beforeSend: async () => { synced++; } };
  await sched.tick(db, opts); await sched.tick(db, opts);
  assert.equal(sent.length, 1); assert.equal(synced, 1);
  assert.deepEqual([sent[0].report, sent[0].from, sent[0].to, sent[0].trigger], ['daily', '2026-12-15', '2026-12-15', 'cron']);
  // วันหยุดไม่มีบิล = ไม่ส่ง
  await sched.tick(db, { ...opts, now: new Date(2026, 11, 16, 10, 0) });
  assert.equal(sent.length, 1);
});

test('รอบอัตโนมัติที่ล้มก่อนส่ง บันทึกลงประวัติ', async () => {
  const db = freshDb();
  db.prepare("INSERT INTO line_targets (target_id, active) VALUES ('W', 1)").run();
  const { recordFailure } = require('../lib/lineWeeklyReport');
  await sched.runReport(db, 'weekly', { now: new Date(2026, 11, 14, 8, 30), log: quiet, sender: { activeTargets, recordFailure, async sendReport() { throw new Error('วาดรูปไม่ได้'); } } });
  const r = db.prepare('SELECT report, status, error FROM line_report_runs').all();
  assert.equal(r.length, 1); assert.equal(r[0].status, 'failed'); assert.equal(r[0].error, 'วาดรูปไม่ได้');
});

test('ไม่นับรายได้รหัสสินค้า ST001/ST002 และบิล IT/IV ใช้ยอดบรรทัดก่อน VAT (2026-12-17)', () => {
  const db = freshDb();
  const D = '2026-11-20';
  const c = 'RECON-ST-1';
  db.prepare("INSERT INTO invoice_sales_daily (company, d, cust_code, slm_code, amount, invoice_count) VALUES ('TSS',?,?,'',1000,1)").run(D, c);
  const line = db.prepare("INSERT INTO sales_lines_daily (company, d, cust_code, slm_code, sku, unit_code, qty, qty_base, amount) VALUES ('TSS',?,?,'',?,'',1,1,?)");
  line.run(D, c, '10002', 900); line.run(D, c, 'ST001', 60); line.run(D, c, 'st002 ', 40);
  db.prepare("INSERT INTO sales_return_lines (company, doc_num, seq_num, d, cust_code, sku, name, unit_code, qty, qty_base, amount, ref_doc) VALUES ('TSS','CN9','1',?,?,'ST001','',?,1,1,10,'AB1')").run(D, c, '');
  const head = db.prepare("INSERT INTO invoice_heads (doc_num, doc_date, cust_code, slm_code, so_num, total, rectyp, company) VALUES (?,?,?,'','',?,'3','TSS')");
  head.run('IV6911001', D, c, 107); head.run('IT6911001', D, c, 53.5);
  const il = db.prepare("INSERT INTO invoice_lines (company, doc_num, seq_num, doc_date, sku, warehouse, qty, line_value) VALUES ('TSS',?,?,?,?,'',1,?)");
  il.run('IV6911001', '1', D, '50001', 100); il.run('IT6911001', '1', D, 'ST002', 50);
  // 1000 − 60 − 40 + 10 (ลดหนี้ ST001) + 100 (IV ก่อน VAT) + 0 (IT มีแต่ ST002)
  assert.equal(mgs.salesByCustomer(db, { from: D, to: D }).get(c), 1010);
  const fee = mgs.feeDocRows(db, { from: D, to: D });
  assert.equal(fee.find((r) => r.doc_num === 'IT6911001').excluded, 50);
});
