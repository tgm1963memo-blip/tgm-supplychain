'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { build, recipeBook, pivotRows } = require('../scripts/consi-special-price');

const d = new Date('2026-12-10T00:00:00Z');
const head = (DOCNUM, x = {}) => ({ DOCNUM, DOCDAT: d, RECTYP: '3', DOCSTAT: 'N', CUSCOD: 'BB-1', SONUM: '', ...x });
const line = (DOCNUM, qty, x = {}) => ({ DOCNUM, DOCDAT: d, SEQNUM: '  1', STKCOD: '90022-1', TRNQTY: qty, TRNVAL: qty * 99, REFNUM: 'SE1        1', ...x });
const note = (REMARK, DOCNUM = 'SE1') => ({ DOCNUM, SEQNUM: '1', REMARK });
const run = (o) => build({ headers: [head('DB1')], stcrd: [line('DB1', 30)], remarks: [], from: '2026-12-01', to: '2026-12-31', ...o });

test('แตกรายการย่อยจาก SO อ้างอิง ใช้ราคาโปรของรหัสรวม', () => {
  const r = run({ remarks: [note('10140-134 เบค่อน 400 กรัม20p'), note('80004-280 เบค่อนพัน 280 กรัม10p')] });
  assert.deepEqual(r.rows.map((x) => [x.code, x.qty, x.price, x.amount]), [['10140-134', 20, 99, 1980], ['80004-280', 10, 99, 990]]);
  assert.equal(r.check.length, 0);
});

test('หมายเหตุในใบกำกับเองมาก่อน SO', () => {
  const r = run({ remarks: [note('10140-134 จากSO 30p'), note('10002-62 จากบิล 30p', 'DB1')] });
  assert.deepEqual(r.rows.map((x) => x.code), ['10002-62']);
});

test('อ้างอิง SO บรรทัดที่ไม่มีหมายเหตุ ไม่หยิบรายการของบรรทัดอื่น', () => {
  const r = run({ headers: [head('DB1', { SONUM: 'SE1' })], stcrd: [line('DB1', 30, { REFNUM: 'SE1        2' })], remarks: [note('10140-134 เบค่อน 30p')] });
  assert.equal(r.rows.length, 0);
  assert.equal(r.check.length, 1);
});

test('ตัดใบยกเลิก ใบลดหนี้ ใบไม่มีหัว และนอกช่วงวันที่', () => {
  const late = new Date('2027-01-01T00:00:00Z');
  const r = run({
    headers: [head('DB1', { DOCSTAT: 'C' }), head('CN1', { RECTYP: '5' }), head('DB3', { DOCDAT: late })],
    stcrd: [line('DB1', 30), line('CN1', 30), line('DB2', 30), line('DB3', 30, { DOCDAT: late })],
    remarks: [note('10140-134 เบค่อน 30p')],
  });
  assert.equal(r.rows.length, 0);
  assert.deepEqual(r.dropped.map((x) => x.doc).sort(), ['DB1', 'DB2']);
});

test('ไม่มีช่อง DOCSTAT = หยุด ไม่ปล่อยผลที่ไม่ได้กรอง', () => {
  const h = head('DB1'); delete h.DOCSTAT;
  assert.throws(() => run({ headers: [h] }), /DOCSTAT/);
});

test('ลืมพิมพ์ p รับเลขท้ายเมื่อยอดลงตัวเท่านั้น', () => {
  const ok = run({ remarks: [note('20482-340ไส้กรอกจัมโบ้340กรัม10'), note('10140-134 เบค่อน 20p')], stmas: [{ STKCOD: '20482-340' }] });
  assert.deepEqual([ok.rows[0].qty, ok.rows[0].name, ok.check.length], [10, 'ไส้กรอกจัมโบ้340กรัม', 0]);
  const bad = run({ remarks: [note('20482-340ไส้กรอกจัมโบ้340กรัม15'), note('10140-134 เบค่อน 20p')], stmas: [{ STKCOD: '20482-340' }] });
  assert.equal(bad.rows[0].qty, null);
  assert.equal(bad.check.length, 1);
});

test('จำนวนที่ตกไปบรรทัดถัดไป ต่อกลับเข้าสินค้าเดิม', () => {
  const r = run({ remarks: [note('10274-90 ไส้กรอกไก่ 90 กรัม (4แพค/set)'), note('10p'), note('80004-280 เบค่อนพัน 20p')] });
  assert.deepEqual(r.rows.map((x) => [x.code, x.qty]), [['10274-90', 10], ['80004-280', 20]]);
  assert.equal(r.check.length + r.unused.length, 0);
});

test('ไส้ในชุด 95028 ไม่คิดราคา ยอดไม่ซ้ำ', () => {
  const r = run({ remarks: [note('10124 ไส้กรอกรมควัน(พิเศษ) 100 กรัม)3กก'), note('95028 ชุดไส้กรอกบุฟเฟ่ต์ 400 กรัม30p')] });
  assert.deepEqual(r.rows.map((x) => x.amount), [null, 2970]);
  assert.equal(r.check.length, 0);
});

test('ชุด 95029-x มีไส้ในแบบเดียวกัน', () => {
  const r = run({ remarks: [note('95029-1A ชุดบุฟเฟ่ต์ พรีเมี่ยม 400 กรัม30p'), note('10124-5 ไส้กรอก 100 กรัม)3กก')] });
  assert.deepEqual(r.rows.map((x) => x.amount), [2970, null]);
  assert.equal(r.check.length, 0);
});

test('สินค้าเดียวไม่ได้พิมพ์จำนวน ใช้จำนวนรหัสรวมและบอกในหมายเหตุ', () => {
  const r = run({ remarks: [note('95040 ชุดตรุษจีน 2026')], stmas: [{ STKCOD: '95040' }] });
  assert.deepEqual([r.rows[0].qty, r.rows[0].amount, r.rows[0].name], [30, 2970, 'ชุดตรุษจีน 2026']);
  assert.match(r.rows[0].remark, /ไม่ได้ระบุจำนวน/);
});

test('บรรทัด "ประกอบด้วย" ถูกดึงมา และไส้ในมีรหัสชุดบุฟเฟ่ต์', () => {
  for (const lead of ['ประกอบด้วย 10124 ไส้กรอกรมควัน 100 กรัม)3กก', 'สินค้าประกอบด้วย:10124 ไส้กรอกรมควัน 100 กรัม)3กก', '(ประกอบด้วย 10124 ไส้กรอกรมควัน 100 กรัม 3กก)', 'ประกอบด้วย 10124 ไส้กรอกรมควัน 100 กรัม']) {
    const r = run({ remarks: [note('95029-1 ชุดบุฟเฟ่ต์ 400 กรัม30p'), note(lead), note('10183-11 เบค่อน 100 กรัม3กก')] });
    assert.deepEqual(r.rows.map((x) => [x.kit, x.code, x.amount]), [['95029-1', '95029-1', 2970], ['95029-1', '10124', null], ['95029-1', '10183-11', null]], lead);
    assert.equal(r.check.length, 0);
  }
});

test('ไส้ในแบบมีเลขข้อ ผูกกับรหัสชุดที่อยู่ก่อนหน้า', () => {
  const r = run({ remarks: [note('60103-3 สเต็ก 250 กรัม20p'), note('20426-A ชุดปิคนิค 10p'), note('ประกอบด้วย 1..10002-62 ค็อกเทล 100 กรัม'), note('2..10275-6 ปิคนิคเบค่อน 120 กรัม')] });
  assert.deepEqual(r.rows.map((x) => [x.kit, x.code, x.amount]), [['', '60103-3', 1980], ['', '20426-A', 990], ['20426-A', '10002-62', null], ['20426-A', '10275-6', null]]);
  assert.equal(r.unused.length + r.check.length, 0);
});

test('บรรทัด "ประกอบด้วย" นอกชุดบุฟเฟ่ต์: นับยอดเมื่อเป็นส่วนของจำนวนรวม', () => {
  const r = run({ remarks: [note('ประกอบด้วย 10140-134 เบค่อน 20p'), note('80004-280 เบค่อนพัน 10p')] });
  assert.deepEqual(r.rows.map((x) => [x.kit, x.amount]), [['', 1980], ['', 990]]);
});

test('"ประกอบด้วย" ไม่มีรหัส ยังแสดงชื่อ · หมายเหตุอื่นไปชีตที่ไม่ได้ใช้', () => {
  const r = run({ remarks: [note('10140-134 เบค่อน 30p'), note('ประกอบด้วย ไส้กรอกรวม'), note('ประกอบด้วย'), note('ส่งก่อนเที่ยง')] });
  assert.deepEqual(r.rows.map((x) => [x.code, x.name, x.amount]), [['10140-134', 'เบค่อน', 2970], ['', 'ไส้กรอกรวม', null]]);
  assert.deepEqual(r.unused.map((x) => x.note), ['ประกอบด้วย', 'ส่งก่อนเที่ยง']);
});

test('ไม่มีหมายเหตุ หรือจำนวนไม่ตรง = เข้าชีตต้องตรวจ', () => {
  assert.equal(run({}).check[0].problem, 'ไม่มีรายการย่อยในหมายเหตุ');
  assert.match(run({ remarks: [note('10140-134 เบค่อน 50p')] }).check[0].problem, /ไม่เท่ากับ/);
});

const bom = (PSTKCOD, SEQNUM, STKCOD, BOMQTY, STNPR) => ({ PSTKCOD, SEQNUM, STKCOD, BOMQTY, STNPR });
const sku = (STKCOD, STKDES, QUCOD = 'แพ') => ({ STKCOD, STKDES, QUCOD });
const sum = (rows, k) => Math.round(rows.reduce((s, x) => s + x[k], 0) * 100) / 100;
const pivot = (remarks, consi, tss = {}, o = {}) => {
  const src = (company, x) => ({ company, stbom: x.stbom || [], stmas: x.stmas || [] });
  return pivotRows(run({ remarks, ...o }).lines, recipeBook([src('CONSI', consi), src('TSS', tss)], [{ TABTYP: '20', TYPCOD: 'กก', TYPDES: 'กิโลกรัม' }]));
};

test('Pivot: รหัสชุดแตกตามสูตร จำนวนชุดไม่ซ้ำ ยอดแบ่งตามต้นทุนและรวมเท่าใบ', () => {
  const p = pivot([note('20421-A เซท 10p'), note('10140-134 เบค่อน 20p')], { stbom: [bom('20421-A', '  2', '20284-5', 1, 20), bom('20421-A', '  1', '20421-413', 1, 42)], stmas: [sku('20284-5', 'อาราบิกิ')] });
  assert.deepEqual(p.rows.map((x) => [x.type, x.code, x.qty, x.subCode, x.subQty, x.amount]), [
    ['สินค้าชุด', '20421-A', 10, '20421-413', 10, 670.65], ['สินค้าชุด', '20421-A', 0, '20284-5', 10, 319.35], ['สินค้าเดี่ยว', '10140-134', 20, '10140-134', 20, 1980]]);
  assert.deepEqual([sum(p.rows, 'qty'), sum(p.rows, 'amount')], [30, 2970]);
});

test('Pivot: สูตร 95028 ต่อ 10 ถ้วยถูกหาร และไส้ในจากหมายเหตุไม่นับซ้ำ', () => {
  const p = pivot([note('95028 ชุดบุฟเฟ่ต์ 400 กรัม30p'), note('10124 ไส้กรอก 100 กรัม)3กก')], { stbom: [bom('95028', '1', '10021-1', 1, 119), bom('95028', '2', '10124', 1, 118)], stmas: [sku('95028', 'ชุดไส้กรอกบุฟเฟ่(1ชุด/10ถ้วย)'), sku('10124', 'รมควัน', 'กก')] });
  assert.deepEqual(p.rows.map((x) => [x.subCode, x.per, x.subQty]), [['10021-1', 0.1, 3], ['10124', 0.1, 3]]);
  assert.equal(p.rows[1].unit, 'กิโลกรัม');
  assert.equal(sum(p.rows, 'amount'), 2970);
});

test('Pivot: วาฟเฟิลหาร 12 และไม่หารซ้ำเมื่อสูตรเป็นต่อชุดแล้ว', () => {
  const qty = (n) => pivot([note('30020-A วาฟเฟิล 30p')], { stbom: [bom('30020-A', '1', '30019', n, 133.71)] }).rows[0].subQty;
  assert.deepEqual([qty(1), qty(0.1)], [2.5, 3]);
});

test('Pivot: CONSI เลิกใช้หรือไม่มีสูตร ใช้สูตร TSS', () => {
  const tss = { stbom: [bom('20167-A', '1', '20167-6', 2, 82)], stmas: [sku('20167-A', '1 แถม 1')] };
  const old = { stbom: [bom('20167-A', '1', '20167-4', 0.2, 30)], stmas: [sku('20167-A', 'เบค่อนแฮม ยกเลิก')] };
  for (const consi of [old, {}]) assert.deepEqual(pivot([note('20167-A เบค่อนแฮม 30p')], consi, tss).rows.map((x) => [x.name, x.subCode, x.subQty]), [['1 แถม 1', '20167-6', 60]]);
});

test('Pivot: ชุดไม่มีสูตร / ต้นทุนเกินราคา / บรรทัดต้องตรวจ บอกในหมายเหตุ ยอดยังครบ', () => {
  const none = pivot([note('20426-A ชุดปิคนิค 30p')], {});
  assert.match(none.rows[0].remark, /ไม่มีสูตร/);
  assert.match(pivot([note('30021-A วาฟเฟิล 30p')], { stbom: [bom('30021-A', '1', '30019', 1, 133)] }).rows[0].remark, /ต้นทุน/);
  const bad = pivot([note('10140-134 เบค่อน 5000p')], {});
  assert.deepEqual(bad.rows.map((x) => [x.type, x.qty, x.amount]), [['ต้องตรวจ', 30, 2970]]);
});
