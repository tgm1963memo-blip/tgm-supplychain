'use strict';

// ตรวจรายงานรายสัปดาห์ 2 ฉบับ (lib/weeklyGroupReport.js) กับฐานข้อมูลจริง — อ่านอย่างเดียว ไม่แก้ข้อมูล ไม่ส่ง LINE
//   node scripts/check-weekly-group.js [from] [to]      (ไม่ใส่ = สัปดาห์ล่าสุดที่จบแล้ว)
// 1) ร้านค้า + ห้าง (คอลัมน์สัปดาห์นี้) เทียบกับรายงานรายวันทั้งช่วง (ส่วนต่าง = แถว Shop ที่รายวันไม่นับ เช่น Shop โรงงานจาก Bplus)
// 2) แถว Shop พระรามสาม เทียบยอดระบบกับยอด POS (Choco + Bplus ย้อนหลัง) ทุกคอลัมน์

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { DatabaseSync } = require('node:sqlite');
const { DB_PATH } = require('../db/init');
const { buildWeeklyGroupReport, applyChocoToGroupReport, weeklyRange, COLS } = require('../lib/weeklyGroupReport');
const { buildDailyReport } = require('../lib/dailySalesReport');

(async () => {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const r = process.argv[2] ? { from: process.argv[2], to: process.argv[3] || process.argv[2] } : weeklyRange();
  const f = (v) => (v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const row = (label, v) => `${String(label).padEnd(28)}${COLS.map((k) => f(v[k]).padStart(16)).join('')}`;
  const shop = buildWeeklyGroupReport(db, { ...r, side: 'shop' });
  const mt = buildWeeklyGroupReport(db, { ...r, side: 'mt' });
  const sum = (rep) => rep.parts.reduce((a, p) => a + p.total.week, 0);
  const daily = buildDailyReport(db, r).parts.reduce((a, p) => a + p.day_total, 0);
  console.log(`ช่วง ${r.from} .. ${r.to}`);
  for (const rep of [shop, mt]) {
    console.log(`\n== ฉบับ${rep.title}: ${f(sum(rep))}`);
    for (const p of rep.parts) {
      console.log(`${''.padEnd(28)}${p.columns.map((c) => `${c.name} ${c.label}`.padStart(16)).join('')}`);
      for (const s of p.sections) {
        console.log(`  ${s.title}`);
        for (const x of s.rows) console.log('    ' + row(x.label, x.v));
        console.log('  ' + row(`รวม${s.title}`, s.total));
      }
      console.log(row(`รวมกลุ่ม${rep.title}`, p.total));
    }
  }
  const shopRows = shop.parts.flatMap((p) => p.sections.filter((s) => s.shops)).reduce((a, s) => a + s.total.week, 0);
  console.log(`\nรายวันรวมช่วงนี้           ${f(daily)}`);
  console.log(`ร้านค้า + ห้าง              ${f(sum(shop) + sum(mt))}`);
  console.log(`ส่วนต่าง                   ${f(sum(shop) + sum(mt) - daily)}  (แถว Shop/Online รวม ${f(shopRows)} — ส่วนต่างควรมาจากแถวเหล่านี้)`);
  // เทียบทีละแถวกับรายวัน — Online ต้องเท่ากัน · แถวอื่นต่างได้เฉพาะลูกค้า Shop โรงงาน/พระรามสาม ที่ย้ายไปแถว Shop
  const byGroup = new Map();
  for (const p of buildDailyReport(db, r).parts) for (const s of p.sections.filter((x) => x.title === 'ร้านค้าทั่วไป')) for (const x of s.rows) byGroup.set(x.label, (byGroup.get(x.label) || 0) + x.amount);
  const wk = new Map(shop.parts.flatMap((p) => p.sections.flatMap((s) => s.rows.map((x) => [x.label, x.v.week]))));
  console.log(`\n${'ฉบับร้านค้าเทียบรายวัน'.padEnd(28)}${['รายสัปดาห์', 'รายวันรวม', 'ต่าง'].map((x) => x.padStart(16)).join('')}`);
  for (const g of new Set([...wk.keys(), ...byGroup.keys()])) {
    const w = wk.get(g) || 0, d = byGroup.get(g) || 0;
    console.log(`${g.padEnd(28)}${[w, d, w - d].map((v) => f(v).padStart(16)).join('')}`);
  }
  const rama3 = () => shop.parts.flatMap((p) => p.sections.flatMap((s) => s.rows.filter((x) => x.label === 'Shop พระรามสาม').map((x) => ({ ...x.v }))));
  const before = rama3();
  await applyChocoToGroupReport(shop);
  const after = rama3();
  console.log('\nShop พระรามสาม');
  before.forEach((v, i) => { console.log('  ' + row('ยอดระบบ', v)); console.log('  ' + row('ยอด POS', after[i])); });
  console.log(shop.choco_note || '');
  const unknown = [...shop.parts, ...mt.parts].flatMap((p) => p.unknown);
  console.log(`\nรหัสที่ยังไม่อยู่ในมาสเตอร์ ${unknown.length} ราย${unknown.length ? ': ' + unknown.slice(0, 15).map((u) => `${u.code} ${f(u.amount)}`).join(', ') : ''}`);
})().catch((e) => { console.error(e); process.exit(1); });
