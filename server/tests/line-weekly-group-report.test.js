const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { runMigrations } = require('../db/migrations');
const { buildWeeklyGroupReport, applyChocoToGroupReport, weeklyRange, compareRanges } = require('../lib/weeklyGroupReport');
const { buildDailyReport } = require('../lib/dailySalesReport');
const mgs = require('../lib/masterGroupSales');
const sched = require('../lib/lineReportScheduler');
const { TARGET_COL } = require('../lib/lineWeeklyReport');

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  return db;
}
const master = mgs.loadMaster();
const codeOf = (type, group) => {
  const c = [...master.groups.keys()].find((k) => mgs.clean(master.types.get(k)) === type && mgs.clean(master.groups.get(k)) === group);
  assert.ok(c, `${type}|${group} ต้องมีในมาสเตอร์`);
  return c;
};
const seller = (db) => (co, d, code, amt) => db.prepare('INSERT INTO invoice_sales_daily (company, d, cust_code, slm_code, amount, invoice_count) VALUES (?,?,?,?,?,1)').run(co, d, code, '', amt);
const rowOf = (part, title, label) => part.sections.find((s) => s.title === title)?.rows.find((r) => r.label === label);

test('ช่วงรายสัปดาห์ = จันทร์–อาทิตย์ที่จบแล้ว', () => {
  assert.deepEqual(weeklyRange(new Date(2026, 11, 14)), { from: '2026-12-07', to: '2026-12-13' }); // จันทร์
  assert.deepEqual(weeklyRange(new Date(2026, 11, 18)), { from: '2026-12-07', to: '2026-12-13' }); // ศุกร์
  assert.deepEqual(weeklyRange(new Date(2026, 11, 20)), { from: '2026-12-07', to: '2026-12-13' }); // อาทิตย์ = สัปดาห์ก่อน
  assert.deepEqual(weeklyRange(new Date(2026, 11, 21)), { from: '2026-12-14', to: '2026-12-20' });
});

test('แยก 2 ฉบับ: ร้านค้า / ห้าง · สะสมเดือน · ร้านค้า + ห้าง = รายวันทั้งสัปดาห์', () => {
  const db = freshDb();
  const sale = seller(db);
  const makro = codeOf('ขายขาด', 'Makro TSS'), tops = codeOf('ฝากขาย', 'Tops (ยอดสั่ง)'), online = codeOf('ร้านค้าทั่วไป', 'Online');
  const lotus = codeOf('ฝากขาย/ใบกำกับ', 'โลตัส TSS'), shop = codeOf('ร้านค้าทั่วไป', 'ร้านค้าทั่วไป');
  sale('TSS', '2026-12-08', makro, 1000); sale('CONSI', '2026-12-09', tops, 200); sale('TSS', '2026-12-10', online, 300);
  sale('TSS', '2026-12-11', shop, 50); sale('TSS', '2026-12-12', lotus, 9999); sale('TSS', '2026-12-13', 'NEW-CODE-1', 7);
  sale('TSS', '2026-12-02', makro, 100); sale('TSS', '2026-12-02', shop, 10); sale('TSS', '2026-12-14', makro, 5555);
  const r = { from: '2026-12-07', to: '2026-12-13' };
  const s = buildWeeklyGroupReport(db, { ...r, side: 'shop' }).parts[0];
  const m = buildWeeklyGroupReport(db, { ...r, side: 'mt' }).parts[0];
  assert.equal(rowOf(m, 'ขายขาด', 'Makro TSS').v.week, 1000);
  assert.equal(rowOf(m, 'ขายขาด', 'Makro TSS').v.prev_week, 100); // 2 ธ.ค. อยู่ในสัปดาห์ก่อน 30 พ.ย.–6 ธ.ค.
  assert.equal(rowOf(m, 'ฝากขาย', 'Tops (ยอดสั่ง)').v.week, 200);
  assert.equal(m.sections.find((x) => x.title === 'ฝากขาย/ใบกำกับ'), undefined); // โลตัส TSS ไม่นับ
  assert.equal(rowOf(s, 'ร้านค้าทั่วไป', 'ร้านค้าทั่วไป').v.week, 57);
  assert.equal(rowOf(s, 'Shop และ Online', 'Online').v.week, 300); // กลุ่ม Online ในมาสเตอร์รวมเข้าแถว Online
  assert.equal(rowOf(s, 'ร้านค้าทั่วไป', 'Online'), undefined);
  assert.equal(s.total.week, 357);
  assert.equal(s.total.prev_week, 10);
  assert.equal(m.total.week, 1200);
  assert.deepEqual(s.unknown.map((u) => u.code), ['NEW-CODE-1']);
  // รายวันรวมทั้งสัปดาห์ = ร้านค้า + ห้าง
  const daily = buildDailyReport(db, r).parts.reduce((a, p) => a + p.day_total, 0);
  assert.equal(daily, s.total.week + m.total.week);
});

test('Shop โรงงานจาก Bplus อยู่ฉบับร้านค้า ไม่นับซ้ำในแถวมาสเตอร์ · ฝากขาย/TSS-NV ไม่นับในแถว Shop', () => {
  const db = freshDb();
  const sale = seller(db);
  const prof = db.prepare("INSERT INTO customer_profiles (code, name, exec_channel, exec_channel_source) VALUES (?, ?, ?, 'manual')");
  prof.run('POS-1', 'Shop โรงงาน', 'shop_factory'); prof.run('R3-1', 'Shop พระราม 3', 'shop_rama3');
  sale('BP-TGM', '2026-12-08', 'POS-1', 800); sale('TSS', '2026-12-09', 'R3-1', 60); sale('TSS-NV', '2026-12-09', 'R3-1', 9999);
  const s = buildWeeklyGroupReport(db, { from: '2026-12-07', to: '2026-12-13', side: 'shop' }).parts[0];
  assert.equal(rowOf(s, 'Shop และ Online', 'Shop โรงงาน').v.week, 800);
  assert.equal(rowOf(s, 'Shop และ Online', 'Shop พระรามสาม').v.week, 60);
  assert.equal(rowOf(s, 'Shop และ Online', 'Online').v.week, 0); // แถว Shop แสดงเสมอ
  assert.equal(s.sections.find((x) => x.title === 'ร้านค้าทั่วไป'), undefined); // R3-1 ไม่อยู่ในมาสเตอร์ แต่ไม่ไปโผล่ในแถวร้านค้าทั่วไป
  assert.equal(s.total.week, 860);
});

test('Online ยึดมาสเตอร์ ยอดเท่ารายวัน: ลูกค้าหมวด online ไม่เสียยอด TSS-NV · รหัส 01-ON ใหม่ไม่ปนร้านค้า · ลูกค้าที่เพิ่ม 23 ธ.ค. 2569', () => {
  const db = freshDb();
  const sale = seller(db);
  const ch = db.prepare("INSERT OR REPLACE INTO customer_profiles (code, name, exec_channel, exec_channel_source) VALUES (?, ?, 'online', 'manual')");
  const shop = codeOf('ร้านค้าทั่วไป', 'ร้านค้าทั่วไป');
  ch.run('01-OS-0001', 'Shopee'); ch.run('NEW-ONLINE', 'ใหม่'); ch.run(shop, 'มาสเตอร์ว่าเป็นร้านค้า'); ch.run('BP-ONLINE', 'โรงงาน');
  const D = '2026-12-08';
  sale('TSS', D, '01-OS-0001', 100); sale('TSS-NV', D, '01-OS-0001', 20); sale('TSS', D, 'NEW-ONLINE', 3); sale('TSS', D, shop, 1000);
  sale('TSS', D, '01-ON-9999', 7); sale('TSS', D, '01-ON-0292', 200); sale('TSS', D, '01-ON-0294', 300);
  for (const c of ['30-LF-1068', 'AK-LF-3892', '30-LF-1069', 'AK-LF-3893']) sale('TSS', D, c, 10);
  sale('TSS', D, '30-NW-3001', 5000); sale('BP-TGM', D, 'BP-ONLINE', 9999);
  const r = { from: '2026-12-07', to: '2026-12-13' };
  const s = buildWeeklyGroupReport(db, { ...r, side: 'shop' }).parts[0];
  const m = buildWeeklyGroupReport(db, { ...r, side: 'mt' }).parts[0];
  assert.equal(rowOf(s, 'Shop และ Online', 'Online').v.week, 630);
  assert.equal(rowOf(s, 'ร้านค้าทั่วไป', 'ร้านค้าทั่วไป').v.week, 1040);
  assert.equal(rowOf(m, 'ขายขาด', 'Makro TGM').v.week, 5000);
  assert.deepEqual(s.unknown.map((u) => [u.code, u.group]), [['01-ON-9999', 'Online'], ['NEW-ONLINE', 'Online']]);
  assert.equal(buildDailyReport(db, r).parts.reduce((a, p) => a + p.day_total, 0), s.total.week + m.total.week);
});

test('4 คอลัมน์: สัปดาห์ก่อน / ช่วงเดียวกันเดือนก่อน / ปีก่อน · สัปดาห์คร่อมปีเป็นรูปเดียว', () => {
  assert.deepEqual(compareRanges({ from: '2026-12-07', to: '2026-12-13' }), {
    week: { from: '2026-12-07', to: '2026-12-13' }, prev_week: { from: '2026-11-30', to: '2026-12-06' },
    prev_month: { from: '2026-11-07', to: '2026-11-13' }, prev_year: { from: '2025-12-07', to: '2025-12-13' },
  });
  // วันที่เกินสิ้นเดือนปลายทาง = วันสุดท้ายของเดือนนั้น
  assert.deepEqual(compareRanges({ from: '2027-03-25', to: '2027-03-31' }).prev_month, { from: '2027-02-25', to: '2027-02-28' });
  assert.deepEqual(compareRanges({ from: '2028-02-28', to: '2028-03-05' }).prev_year, { from: '2027-02-28', to: '2027-03-05' });
  const db = freshDb();
  const sale = seller(db);
  const makro = codeOf('ขายขาด', 'Makro TSS');
  sale('TSS', '2026-12-30', makro, 10); sale('TSS', '2027-01-02', makro, 1); // สัปดาห์นี้ (คร่อมปี)
  sale('TSS', '2026-12-22', makro, 20); // สัปดาห์ก่อน 21–27 ธ.ค.
  sale('TSS', '2026-11-29', makro, 30); sale('TSS', '2026-12-02', makro, 3); // เดือนก่อน 28 พ.ย.–3 ธ.ค.
  sale(Object.keys(require('../routes/dashboardExec').yearSources(2025)).find((c) => require('../routes/dashboardExec').yearSources(2025)[c] === 'TSS'), '2025-12-29', makro, 40); // ปีก่อน 28 ธ.ค. 68–3 ม.ค. 69
  const rep = buildWeeklyGroupReport(db, { from: '2026-12-28', to: '2027-01-03', side: 'mt' });
  assert.equal(rep.parts.length, 1);
  assert.deepEqual(rep.parts[0].total, { week: 11, prev_week: 20, prev_month: 33, prev_year: 40 });
  assert.equal(rep.parts[0].label, '28/12/69-3/1/70');
  assert.equal(buildWeeklyGroupReport(db, { from: '2026-12-14', to: '2026-12-20', side: 'mt' }).empty, true);
});

test('ตั้งกลุ่มเองทับมาสเตอร์ · ย้ายลูกค้าข้ามฉบับได้ · ลบแล้วกลับไปใช้มาสเตอร์', () => {
  const db = freshDb();
  const sale = seller(db);
  const shop = codeOf('ร้านค้าทั่วไป', 'ร้านค้าทั่วไป');
  sale('TSS', '2026-12-08', shop, 40); sale('TSS', '2026-12-08', 'NEW-CODE-2', 5);
  const r = { from: '2026-12-07', to: '2026-12-13' };
  const put = db.prepare('INSERT INTO exec_customer_groups (cust_code, type, grp) VALUES (?, ?, ?)');
  put.run(shop, 'ขายขาด', 'ห้างทดสอบ'); put.run('NEW-CODE-2', 'ร้านค้าทั่วไป', 'เบเกอรี่');
  assert.deepEqual(mgs.classifier(db)(shop), { type: 'ขายขาด', group: 'ห้างทดสอบ', known: true, source: 'override' });
  const m = buildWeeklyGroupReport(db, { ...r, side: 'mt' }).parts[0];
  const s = buildWeeklyGroupReport(db, { ...r, side: 'shop' }).parts[0];
  assert.equal(rowOf(m, 'ขายขาด', 'ห้างทดสอบ').v.week, 40);
  assert.equal(rowOf(s, 'ร้านค้าทั่วไป', 'เบเกอรี่').v.week, 5);
  assert.equal(s.unknown.length, 0);
  db.prepare('DELETE FROM exec_customer_groups').run();
  assert.equal(mgs.classifier(db)(shop).source, 'master');
  assert.equal(buildWeeklyGroupReport(db, { ...r, side: 'mt' }).empty, true);
});

test('ยอดหน้าร้าน Shop พระรามสาม: ก่อน 27 พ.ค. 2569 จาก Bplus ย้อนหลัง · หลังจากนั้นต้องใช้ Choco', async () => {
  const choco = require('../lib/chocoPos');
  const jan68 = await choco.salesTotal(null, '2025-01-01', '2025-01-31');
  assert.equal(jan68.total, 724257); // ตรงแผ่น สรุปรายเดือน ในไฟล์ Bplus
  assert.equal(jan68.covered, true);
  assert.deepEqual(jan68.sources, ['bplus']);
  assert.equal((await choco.salesTotal(null, '2014-01-01', '2014-01-31')).covered, false); // ก่อนไฟล์เริ่ม
  assert.equal(choco.posSwitch(), '2026-09-01'); // Bplus ถึง 31 ส.ค. 2569 → Choco ตั้งแต่ 1 ก.ย.
  const jun69 = await choco.salesTotal(null, '2026-06-01', '2026-06-30'); // ช่วง 27 พ.ค.–31 ส.ค. ใช้ Bplus ไม่ต้องล็อกอิน
  assert.deepEqual(jun69.sources, ['bplus']); assert.ok(jun69.covered && jun69.total > 0);
  await assert.rejects(choco.salesTotal(null, '2026-08-25', '2026-09-02'), /Choco/); // ช่วงคร่อมวันสลับต้องล็อกอิน
  assert.equal(await choco.tokenFor([{ from: '2025-12-07', to: '2025-12-13' }]), null); // ย้อนหลังล้วน ไม่ต้องล็อกอิน
});

test('Shop พระรามสามทุกคอลัมน์ใช้ยอดหน้าร้าน · ไม่มีข้อมูลหน้าร้าน = คงยอดระบบ', async () => {
  const v = () => ({ week: 5, prev_week: 5, prev_month: 5, prev_year: 5 });
  const rep = {
    side: 'shop', parts: [{
      ranges: compareRanges({ from: '2026-12-07', to: '2026-12-13' }),
      sections: [{ title: 'Shop และ Online', shops: true, rows: [{ label: 'Shop พระรามสาม', v: v() }], total: v() }],
      total: v(),
    }],
  };
  const fake = { ...require('../lib/chocoPos'), tokenFor: async () => 't', salesTotal: async (t, from) => (from < '2026-05-27' ? { total: 0, bills: 0, covered: false, sources: ['bplus'] } : { total: from === '2026-11-30' ? 200 : 100, bills: 1, covered: true, sources: ['choco'] }) };
  await applyChocoToGroupReport(rep, fake);
  const p = rep.parts[0];
  assert.deepEqual(p.sections[0].rows[0].v, { week: 100, prev_week: 200, prev_month: 100, prev_year: 5 });
  assert.deepEqual(p.total, { week: 100, prev_week: 200, prev_month: 100, prev_year: 5 });
  assert.match(rep.choco_note, /Choco POS.*ปีก่อนใช้ยอดในระบบ/);
});

test('ตารางส่ง/กลุ่มไลน์: มี 2 รายงานใหม่ ปิดไว้ก่อน ส่งวันจันทร์', () => {
  const db = freshDb();
  sched.ensureSchedules(db, {}, new Date(2026, 11, 14, 6, 0));
  const get = (r) => sched.listSchedules(db).find((s) => s.report === r);
  for (const r of ['weekly_shop', 'weekly_mt']) {
    assert.equal(get(r).enabled, 0);
    assert.equal(get(r).days, '1');
    assert.ok(TARGET_COL[r]);
  }
  assert.deepEqual(sched.defaultRange('weekly_mt', new Date(2026, 11, 14)), { from: '2026-12-07', to: '2026-12-13' });
  db.prepare("INSERT INTO line_targets (target_id, name, weekly_shop_active) VALUES ('G1', 'ร้านค้า', 1)").run();
  assert.deepEqual(require('../lib/lineWeeklyReport').activeTargets(db, 'weekly_shop'), ['G1']);
  assert.deepEqual(require('../lib/lineWeeklyReport').activeTargets(db, 'weekly_mt'), []);
});
