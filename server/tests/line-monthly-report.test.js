const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'monthly-report-'));
process.env.LINE_REPORT_IMAGE_DIR = DIR; // ต้องตั้งก่อน require
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const ExcelJS = require('exceljs');
const { runMigrations } = require('../db/migrations');
const mgs = require('../lib/masterGroupSales');
const book = require('../lib/monthlySalesWorkbook');
const files = require('../lib/monthlyReportFiles');
const sched = require('../lib/lineReportScheduler');
const { buildDailyReport } = require('../lib/dailySalesReport');
const { activeTargets } = require('../lib/lineWeeklyReport');
const factors = require('../db/data/monthly-report-kg-factors.json').factors;

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  return db;
}
const master = mgs.loadMaster();
const codeOf = (type, group) => [...master.groups.keys()].find((k) => mgs.clean(master.types.get(k)) === type && mgs.clean(master.groups.get(k)) === group);
const skuOf = (pred) => Object.entries(factors).find(([, v]) => pred(v));
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b}`);

const YM = '2026-12', D = '2026-12-05';
function seed(db) {
  const sale = (code, amt) => db.prepare("INSERT INTO invoice_sales_daily (company, d, cust_code, slm_code, amount, invoice_count) VALUES ('TSS',?,?,'',?,1)").run(D, code, amt);
  const line = (code, sku, unit, qty, base) => db.prepare("INSERT INTO sales_lines_daily (company, d, cust_code, slm_code, sku, unit_code, qty, qty_base, amount) VALUES ('TSS',?,?,'',?,?,?,?,0)").run(D, code, sku, unit, qty, base);
  const ret = (seq, code, sku, unit, qty, base, amt) => db.prepare("INSERT INTO sales_return_lines (company, doc_num, seq_num, d, cust_code, sku, name, unit_code, qty, qty_base, amount, ref_doc) VALUES ('TSS','CN1',?,?,?,?,'สินค้า',?,?,?,?,'AB1')").run(String(seq), D, code, sku, unit, qty, base, amt);
  const c = { makro: codeOf('ขายขาด', 'Makro TGM'), lotus: codeOf('ฝากขาย/ใบกำกับ', 'โลตัส TSS'), online: codeOf('ร้านค้าทั่วไป', 'Online'), staff: codeOf('ค่าใส้กรอก', 'พนักงาน'),
    sample: [...master.types].find(([k, t]) => /^ชิม/.test(t) && master.groups.has(k))[0] };
  sale(c.makro, 1000); sale(c.lotus, 500); sale(c.online, 300); sale(c.staff, 20); sale(c.sample, 9999);
  const [pack, [, f]] = skuOf(([u, x]) => u === 'แพค' && x !== 1), [kgSku] = skuOf(([u, x]) => u === 'กิโลกรัม' && x === 1);
  line(c.makro, pack, 'แพ', 10, 10); ret(1, c.makro, pack, 'แพ', 2, 2, 50);
  line(c.online, kgSku, 'แพ', 3, 7.2); // ขายเป็นแพ็ค ไฟล์นับเป็นกิโลกรัม = ใช้น้ำหนักจริง
  ret(2, c.online, '50012', 'กก', 100, 100, 70); // ส่วนลดส่งเสริมการขาย ไม่ใช่ของคืน
  line('(none)', kgSku, 'กก', 999, 999); line(c.sample, kgSku, 'กก', 999, 999);
  return { c, f, kg: 8 * f + 7.2, pack };
}

test('บาท/กิโลสิ้นเดือน: โลตัส TSS นับ (รายวันไม่นับ), พนักงานนับ, ชิม/แถมไม่นับ, กิโลหักลดหนี้', () => {
  const db = freshDb(), s = seed(db);
  const d = book.buildMonthlyData(db, YM, { shop: { [YM]: 777 } });
  near(d.total, 1820); near(d.totalKg, s.kg);
  const m = d.months[YM];
  near(m['Makro TSS'][0], 1000); near(m['Makro TSS'][1], 8 * s.f); near(m['โลตัส TSS'][0], 500); near(m['พนักงาน'][0], 20);
  assert.deepEqual(m['Shopหน้าร้าน'], [777, null]);
  assert.equal(d.kg.lines.some((l) => l.cust === '(none)' || l.cust === s.c.sample), false);
  assert.deepEqual(d.kg.unknown.map((u) => [u.sku, u.returned, u.factor]), [['50012', 100, null]]);
  near(buildDailyReport(db, { from: D, to: D }).parts[0].day_total, 1300);
});

test('เดือนในไฟล์ประวัติใช้ตามไฟล์ เดือนที่รายงานและหลังจากนั้นคำนวณเอง', () => {
  assert.deepEqual(book.liveMonths('2026-12'), ['2026-12']);
  assert.deepEqual(book.liveMonths('2026-11'), ['2026-11']);
  assert.deepEqual(book.liveMonths('2027-02'), ['2026-12', '2027-01', '2027-02']);
});

test('ไฟล์ Excel: แผ่นครบ ยอดรวมทุกแผ่นตรงกัน ไม่มีคอลัมน์ทุน/กำไร', async () => {
  const db = freshDb(), s = seed(db);
  const salesPath = path.join(DIR, 's.xlsx'), kiloPath = path.join(DIR, 'k.xlsx');
  const rep = await book.writeMonthlyBooks(db, YM, { shop: {}, salesPath, kiloPath });
  near(rep.month.ty, 1820); near(rep.month.ty_kg, s.kg);
  const a = new ExcelJS.Workbook(), b = new ExcelJS.Workbook();
  await a.xlsx.readFile(salesPath); await b.xlsx.readFile(kiloPath);
  assert.deepEqual(a.worksheets.map((w) => w.name), ['สรุปบาท', 'รายลูกค้า', 'เทียบปี', 'คุณหวาน', 'Online']);
  assert.deepEqual(b.worksheets.map((w) => w.name), ['สรุปกิโล', 'สรุปตามสินค้า', 'รายสินค้า×ลูกค้า', 'ใบลดหนี้', 'ตรวจตัวแปลง']);
  const lastOf = (w, col) => w.getCell(w.rowCount, col).value;
  near(lastOf(a.getWorksheet('สรุปบาท'), 3).result, 1820);
  near(lastOf(a.getWorksheet('รายลูกค้า'), 4).result, 1820);
  near(lastOf(b.getWorksheet('สรุปกิโล'), 3).result, s.kg);
  near(lastOf(b.getWorksheet('รายสินค้า×ลูกค้า'), 10).result, s.kg);
  near(lastOf(b.getWorksheet('ใบลดหนี้'), 10).result, 120);
  for (const w of [...a.worksheets, ...b.worksheets]) w.eachRow((r) => r.eachCell((c) => assert.doesNotMatch(String(c.value?.result ?? c.value), /ต้นทุน|กำไร/)));
});

test('วันที่ 10 ตรงเสาร์/อาทิตย์ส่งวันจันทร์ และยอดเป็นเดือนก่อนของรอบนั้น', () => {
  const db = freshDb();
  sched.ensureSchedules(db, {}, new Date(2026, 11, 16, 9, 0));
  const get = () => sched.listSchedules(db).find((x) => x.report === 'monthly');
  const due = (y, m, d) => sched.isDue(get(), new Date(y, m - 1, d, 10, 0));
  assert.equal(due(2027, 1, 10), false); // อาทิตย์
  assert.equal(due(2027, 1, 11), true);
  assert.equal(due(2027, 2, 10), true); // พุธ
  assert.equal(due(2027, 2, 11), false);
  assert.deepEqual(sched.defaultRange('monthly', new Date(2027, 0, 11), '10'), { from: '2026-12-01', to: '2026-12-31' });
  // 28 ก.พ. 2570 เป็นวันอาทิตย์ → ส่ง 1 มี.ค. แต่เป็นยอด ม.ค.
  sched.updateSchedule(db, 'monthly', { days: ['28'] });
  assert.equal(due(2027, 3, 1), true);
  assert.deepEqual(sched.defaultRange('monthly', new Date(2027, 2, 1), '28'), { from: '2027-01-01', to: '2027-01-31' });
  assert.throws(() => sched.updateSchedule(db, 'monthly', { days: ['29'] }), /1–28/);
  assert.throws(() => sched.updateSchedule(db, 'monthly', { days: ['10', '11'] }), /1–28/);
});

test('ลิงก์ไฟล์: หมดอายุแล้วโหลดไม่ได้และลบไฟล์ · เดือนยังไม่จบ/หลายเดือนทำไม่ได้', async () => {
  const db = freshDb(), now = new Date(2027, 0, 11, 10, 0);
  const rep = { empty: false, ym: YM, title: 'ธันวาคม 2569', months: 12, month: { ly: 100, ty: 120, ly_kg: 10, ty_kg: 9 }, ytd: { ly: 1000, ty: 1100, ly_kg: 1, ty_kg: 1 } };
  const build = async (w) => { fs.writeFileSync(w.salesPath, 'a'); fs.writeFileSync(w.kiloPath, 'b'); return rep; };
  const opts = { now, build, shop: async () => ({}) };
  const r = await files.createMonthlyFiles(db, { from: '2026-12-01', to: '2026-12-31' }, opts);
  const t = r.files[0].token;
  assert.equal(files.findFile(db, t, now).filename, 'ยอดขายเดือนธันวาคม 2569.xlsx');
  assert.ok(files.findFile(db, t, new Date(2027, 1, 10, 9, 59)));
  const later = new Date(2027, 1, 10, 10, 1);
  assert.equal(files.findFile(db, t, later), null);
  assert.equal(files.findFile(db, '../../x', now), null);
  files.cleanupFiles(db, later);
  assert.equal(fs.existsSync(path.join(DIR, `${t}.xlsx`)), false);
  const text = files.monthlyText(r);
  assert.match(text, /\+20\.00%/); assert.match(text, /10 ก\.พ\. 2570/); assert.ok(text.includes(`report.html?f=${t}`));
  await assert.rejects(files.createMonthlyFiles(db, { from: '2027-01-01', to: '2027-01-31' }, opts), /จบแล้ว/);
  await assert.rejects(files.createMonthlyFiles(db, { from: '2026-11-01', to: '2026-12-31' }, opts), /1 เดือน/);
});

test('ส่งสิ้นเดือนเฉพาะกลุ่มที่ติ๊ก', () => {
  const db = freshDb();
  db.prepare("INSERT INTO line_targets (target_id, active, daily_active, monthly_active) VALUES ('A',1,1,0),('M',0,0,1)").run();
  assert.deepEqual(activeTargets(db, 'monthly'), ['M']);
});
