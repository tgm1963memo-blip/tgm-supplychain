'use strict';

// เฝ้า VPN (FortiClient SSL-VPN โปรไฟล์ TGM) แล้วแจ้ง LINE เมื่อหลุดในเวลางาน (2026-12-07, ผู้ใช้ขอ)
// เครื่อง DB PC ไปหา Bplus (192.168.10.3) ผ่าน VPN นี้ — VPN หลุด = ดึงยอดโรงงานไม่ได้ · FortiClient รุ่นฟรีไม่มีคำสั่งให้ต่อเองจากสคริปต์
// และ Auto Connect / Always Up ถูกปิดที่ FortiGate จึงแจ้งให้คนกด Connect แทน
// ตรวจจาก IP ของการ์ด VPN: Node (libuv) คืนเฉพาะการ์ดที่ Up — ต่ออยู่ = มี IPv4 ขึ้นต้นด้วย VPN_ADDR_PREFIX (ค่าเริ่ม 10.212.134. ตามที่ FortiGate แจก)
// แยกจาก "เครื่อง Bplus ปิด" ได้ เพราะไม่ได้ยิงไปที่เครื่อง Bplus
// ตั้งค่า .env: VPN_ALERT_LINE_TO = LINE userId/groupId คั่นด้วย , (ไม่ตั้ง = แค่ log) · ขอ userId ได้โดยพิมพ์ "id" หาบอทใน LINE
const os = require('os');

const CHECK_MS = 60 * 1000;
const DOWN_CHECKS = 2;                 // หลุดติดกัน 2 ครั้ง (~2 นาที) ถึงนับว่าหลุด — กันสัญญาณกระตุกสั้น ๆ
const REMIND_MS = 60 * 60 * 1000;      // ยังหลุดอยู่ = เตือนซ้ำทุก 1 ชม. (เฉพาะเวลางาน)
const WORK_START = 8 * 60, WORK_END = 18 * 60; // จ.–ศ. 08:00–18:00 เวลาไทย

function vpnUp(prefix, ifaces = os.networkInterfaces()) {
  return Object.values(ifaces).some((list) => (list || []).some((a) => (a.family === 'IPv4' || a.family === 4) && a.address.startsWith(prefix)));
}

// เวลาไทยจาก UTC (ไม่พึ่งเขตเวลาของเครื่อง)
function bkk(now) {
  const t = new Date(now + 7 * 3600 * 1000);
  return { day: t.getUTCDay(), min: t.getUTCHours() * 60 + t.getUTCMinutes(), hhmm: t.toISOString().slice(11, 16) };
}
function inWorkHours(now) {
  const { day, min } = bkk(now);
  return day >= 1 && day <= 5 && min >= WORK_START && min < WORK_END;
}

const initialState = () => ({ downSince: null, downChecks: 0, alerted: false, lastAlertAt: 0 });

// ตรรกะล้วน (ทดสอบได้): ผลตรวจหนึ่งครั้ง → สถานะใหม่ + ข้อความที่ต้องส่ง (null = ไม่ส่ง)
function step(state, up, now) {
  if (up) {
    const msg = state.alerted
      ? `✅ VPN กลับมาเชื่อมต่อแล้ว (${bkk(now).hhmm} น.) · หลุดไป ${Math.round((now - state.downSince) / 60000)} นาที — ดึงยอด Bplus ได้ตามปกติ`
      : null;
    return { state: initialState(), msg, change: state.downChecks >= DOWN_CHECKS ? 'up' : null };
  }
  const s = { ...state, downSince: state.downSince ?? now, downChecks: state.downChecks + 1 };
  const change = s.downChecks === DOWN_CHECKS ? 'down' : null;
  if (s.downChecks < DOWN_CHECKS || !inWorkHours(now)) return { state: s, msg: null, change };
  if (s.alerted && now - s.lastAlertAt < REMIND_MS) return { state: s, msg: null, change };
  const mins = Math.round((now - s.downSince) / 60000);
  const msg = s.alerted
    ? `⚠️ VPN ยังหลุดอยู่ (นาน ${mins} นาที) — server ดึงยอดโรงงาน Bplus ไม่ได้ · กด Connect ที่ FortiClient (โปรไฟล์ TGM) บนเครื่อง DB PC`
    : `⚠️ VPN หลุด ตั้งแต่ ${bkk(s.downSince).hhmm} น. — server ดึงยอดโรงงาน Bplus ไม่ได้ · กด Connect ที่ FortiClient (โปรไฟล์ TGM) บนเครื่อง DB PC`;
  return { state: { ...s, alerted: true, lastAlertAt: now }, msg, change };
}

function startVpnWatch({ prefix = process.env.VPN_ADDR_PREFIX || '10.212.134.', to = process.env.VPN_ALERT_LINE_TO || '', push } = {}) {
  const targets = to.split(',').map((x) => x.trim()).filter(Boolean);
  const send = push || ((id, text) => require('./lineMessaging').pushMessages(id, [{ type: 'text', text }]));
  let state = initialState();
  console.log(`[vpnWatch] เฝ้า VPN (IP ${prefix}*) ทุก ${CHECK_MS / 1000} วิ · แจ้ง LINE ${targets.length ? `${targets.length} ปลายทาง` : 'ปิด (ไม่ได้ตั้ง VPN_ALERT_LINE_TO)'}`);
  const tick = async () => {
    const now = Date.now();
    const r = step(state, vpnUp(prefix), now);
    state = r.state;
    if (r.change === 'down') console.warn(`[vpnWatch] VPN หลุด at=${new Date(now).toISOString()}`);
    if (r.change === 'up') console.log(`[vpnWatch] VPN กลับมาแล้ว at=${new Date(now).toISOString()}`);
    if (!r.msg || !targets.length) return;
    for (const id of targets) {
      try { await send(id, r.msg); } catch (e) { console.error(`[vpnWatch] ส่ง LINE ไม่ได้ (${id.slice(0, 6)}…):`, e.message); }
    }
  };
  const timer = setInterval(() => { tick().catch((e) => console.error('[vpnWatch]', e.message)); }, CHECK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

module.exports = { startVpnWatch, step, vpnUp, inWorkHours, initialState, DOWN_CHECKS, REMIND_MS };
