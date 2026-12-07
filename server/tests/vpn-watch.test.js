const { test } = require('node:test');
const assert = require('node:assert/strict');
const { step, vpnUp, inWorkHours, initialState, REMIND_MS } = require('../lib/vpnWatch');

// เวลาไทย → epoch ms
const at = (iso) => Date.parse(`${iso}+07:00`);
const MIN = 60000;

test('vpnUp looks for an IPv4 address with the VPN prefix', () => {
  const ifaces = { Ethernet: [{ family: 'IPv4', address: '192.168.1.177' }], 'Ethernet 3': [{ family: 'IPv4', address: '10.212.134.103' }] };
  assert.equal(vpnUp('10.212.134.', ifaces), true);
  assert.equal(vpnUp('10.212.134.', { Ethernet: ifaces.Ethernet }), false);
});

test('working hours are Mon–Fri 08:00–18:00 Bangkok time', () => {
  assert.equal(inWorkHours(at('2026-12-07T08:00:00')), true);  // จันทร์
  assert.equal(inWorkHours(at('2026-12-07T17:59:00')), true);
  assert.equal(inWorkHours(at('2026-12-07T18:00:00')), false);
  assert.equal(inWorkHours(at('2026-12-07T07:59:00')), false);
  assert.equal(inWorkHours(at('2026-12-06T10:00:00')), false); // อาทิตย์
});

test('alerts after 2 failed checks in working hours, reminds hourly, reports recovery once', () => {
  let s = initialState(), r;
  const t0 = at('2026-12-07T10:00:00');
  r = step(s, false, t0); s = r.state;
  assert.equal(r.msg, null);                               // ครั้งแรกยังไม่นับ (กันกระตุก)
  r = step(s, false, t0 + MIN); s = r.state;
  assert.equal(r.change, 'down');
  assert.match(r.msg, /VPN หลุด ตั้งแต่ 10:00/);
  r = step(s, false, t0 + 30 * MIN); s = r.state;
  assert.equal(r.msg, null);                               // ยังไม่ครบชั่วโมง
  r = step(s, false, t0 + MIN + REMIND_MS); s = r.state;
  assert.match(r.msg, /ยังหลุดอยู่ \(นาน 61 นาที\)/);
  r = step(s, true, t0 + 90 * MIN); s = r.state;
  assert.equal(r.change, 'up');
  assert.match(r.msg, /กลับมาเชื่อมต่อแล้ว .* หลุดไป 90 นาที/);
  assert.equal(step(s, true, t0 + 91 * MIN).msg, null);
});

test('a single blip sends nothing; overnight outage alerts at 08:00 with the original start time', () => {
  let s = initialState(), r;
  r = step(s, false, at('2026-12-07T11:00:00')); s = r.state;
  r = step(s, true, at('2026-12-07T11:01:00'));
  assert.equal(r.msg, null);
  assert.equal(r.change, null);

  s = initialState();
  for (let t = at('2026-12-07T02:13:00'); t < at('2026-12-07T08:00:00'); t += 10 * MIN) {
    r = step(s, false, t); s = r.state;
    assert.equal(r.msg, null);                             // นอกเวลางาน — ไม่ส่ง
  }
  r = step(s, false, at('2026-12-07T08:00:00')); s = r.state;
  assert.match(r.msg, /ตั้งแต่ 02:13/);
  // หลุดตอนกลางคืนแล้วกลับมาก่อนเวลางาน (ไม่เคยแจ้ง) — ไม่ต้องแจ้งว่ากลับมา
  s = initialState();
  s = step(s, false, at('2026-12-07T02:00:00')).state;
  s = step(s, false, at('2026-12-07T02:01:00')).state;
  assert.equal(step(s, true, at('2026-12-07T03:00:00')).msg, null);
});
