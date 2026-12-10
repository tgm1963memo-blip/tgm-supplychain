const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildStockMovements } = require('../jobs/importFromExpress');

// เอกสารโอน (LT/VL/TP/RL ...) มี 2 ขาใน STCRD: POSOPR 4 = ออกจากคลังต้นทาง, POSOPR 3 = เข้าคลังปลายทาง
// เดิมถือ "คลัง != 01" เป็นขาปลายทาง → โอนจากคลัง 09 ไป 05 (LT6908347, 2026-12-10) ขาออกที่ 09 ถูกนับเป็น
// reserved/dispatched ด้วย หน้าสรุปสต็อก+ตรวจนับจึงหักยอดซ้ำ
const D = new Date('2026-12-10T00:00:00Z');
function transfer(docnum, sku, from, to, qty) {
  const base = { DOCNUM: docnum, DOCDAT: D, SEQNUM: '1', STKCOD: sku, TRNQTY: qty, XTRNQTY: qty, TFACTOR: 1, TRNVAL: 0, PSTKCOD: '' };
  return [{ ...base, LOCCOD: from, POSOPR: '4' }, { ...base, LOCCOD: to, POSOPR: '3' }];
}
function wms(rows, sku = 'S1') {
  const { wmsDaily } = buildStockMovements(rows, 'TSS');
  return wmsDaily.get(`${sku}|2026-12-10`) || {};
}

test('LT จากคลังจอง 09 ไปฝากขาย 05: นับเป็น consi อย่างเดียว ไม่นับขาออกที่ 09 เป็น reserved/dispatched', () => {
  const d = wms(transfer('LT6908347', 'S1', '09', '05', 15.47));
  assert.equal(d.consi, 15.47);
  assert.equal(d.reserved, 0);
  assert.equal(d.transfer, 0);
  assert.equal(d.dispatched, 0);
});

test('LT จาก 01 เข้าคลัง 09: reserved + dispatched ตามเดิม', () => {
  const d = wms(transfer('LT1', 'S1', '01', '09', 10));
  assert.equal(d.reserved, 10);
  assert.equal(d.dispatched, 10);
  assert.equal(d.consi, 0);
});

test('VL จาก 01 ไปคลังออนไลน์ 11: transfer + dispatched ตามเดิม', () => {
  const d = wms(transfer('VL1', 'S1', '01', '11', 7));
  assert.equal(d.transfer, 7);
  assert.equal(d.dispatched, 7);
});

test('โอนคืนจากฝากขาย 05 กลับ 01: consi ติดลบ (ของกลับเข้าคลังที่นับ)', () => {
  const d = wms(transfer('RL1', 'S1', '05', '01', 4));
  assert.equal(d.consi, -4);
  assert.equal(d.dispatched, 0);
});

test('โอนระหว่างคลังฝากขาย 03 → 05: consi สุทธิ 0', () => {
  const d = wms(transfer('RL2', 'S1', '03', '05', 5));
  assert.equal(d.consi, 0);
});

test('โอนจาก 09 ไปคลังอื่นที่นับ (11): ไม่นับขาออกที่ 09 เป็น reserved', () => {
  const d = wms(transfer('RL3', 'S1', '09', '11', 3));
  assert.equal(d.reserved, 0);
  assert.equal(d.transfer, 3);
});

test('consi_qty ต้องเท่ากับยอดที่หายจากคลังนอกฝากขาย (สมการที่สูตร net ใช้ย้อนยอด)', () => {
  const rows = [
    ...transfer('LT1', 'S1', '01', '05', 10),
    ...transfer('LT2', 'S1', '09', '05', 6),
    ...transfer('RL1', 'S1', '05', '01', 2),
    ...transfer('RL2', 'S1', '03', '04', 1),
    ...transfer('RL3', 'S1', '01', '09', 8),
  ];
  const { daily } = buildStockMovements(rows, 'TSS');
  let nonConsi = 0;
  for (const [k, v] of daily) if (!['03', '04', '05'].includes(k.split('|')[1])) nonConsi += v.transferred;
  assert.equal(wms(rows).consi, -nonConsi);
});
