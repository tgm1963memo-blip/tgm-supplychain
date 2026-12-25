'use strict';

// ตั้ง Webhook URL ใน LINE ให้ตรงกับที่อยู่ปัจจุบันของ server อัตโนมัติ (2026-12-22)
// quick tunnel (*.trycloudflare.com) ได้ชื่อใหม่ทุกครั้งที่รีสตาร์ท — tunnel-watch.js deploy เว็บใหม่ให้ แต่ไม่มีใครแก้ webhook ใน LINE
// → event join/ข้อความไม่มาถึง กลุ่มใหม่ไม่ขึ้นในระบบ (เกิดจริง 2026-12-22: LINE ยังชี้ farmer-washington-union-city)
// ทุก 5 นาที: อ่าน URL จาก LINE → ต่างจาก publicBaseUrl() → ยิงทดสอบที่อยู่ใหม่ (ต้องได้ 401 = webhook ของเราตอบจริง) → PUT ไปที่ LINE
// LINE_WEBHOOK_SYNC=0 ใน .env = ปิด (เช่น ย้ายไปใช้ named tunnel/โดเมนถาวรแล้วตั้งเองใน LINE)

const line = require('./lineMessaging');
const { publicBaseUrl } = require('./publicUrl');

const PATH = '/api/line/webhook';
const INTERVAL_MS = 5 * 60 * 1000;

// ที่อยู่ใหม่ตอบจริงไหม — ลายเซ็นปลอมต้องได้ 401 จาก webhookRouter (DNS ของชื่อ trycloudflare ใหม่ใช้เวลา 2-5 นาที)
async function reachable(url) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'x-line-signature': 'probe' }, body: '{}', signal: AbortSignal.timeout(15000) });
    return r.status === 401;
  } catch { return false; }
}

// คืน { status: 'ok' | 'updated' | 'waiting' | 'skip', from?, to? } · deps ไว้ทดสอบ
async function syncOnce({ base = publicBaseUrl, get = line.getWebhookEndpoint, set = line.setWebhookEndpoint, probe = reachable, configured = line.lineConfigured } = {}) {
  if (!configured()) return { status: 'skip', reason: 'ยังไม่ได้ตั้ง LINE ใน .env' };
  const b = String(base() || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(b)) return { status: 'skip', reason: `ที่อยู่ server ไม่ใช่ https (${b || 'ว่าง'})` };
  const want = b + PATH;
  const cur = (await get()).endpoint || '';
  if (cur === want) return { status: 'ok', to: want };
  if (!(await probe(want))) return { status: 'waiting', from: cur, to: want };
  await set(want);
  return { status: 'updated', from: cur, to: want };
}

function startWebhookSync(opts = {}) {
  if (process.env.LINE_WEBHOOK_SYNC === '0') return null;
  let running = false, lastMsg = '';
  const say = (msg, err) => { if (msg !== lastMsg) { (err ? console.warn : console.log)(msg); lastMsg = msg; } }; // ไม่พิมพ์ซ้ำทุก 5 นาที
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await syncOnce(opts);
      if (r.status === 'updated') say(`[lineWebhook] แก้ Webhook URL ใน LINE: ${r.from || '(ว่าง)'} → ${r.to}`);
      else if (r.status === 'waiting') say(`[lineWebhook] LINE ชี้ ${r.from || '(ว่าง)'} แต่ ${r.to} ยังตอบไม่ได้ — รอรอบถัดไป`, true);
      else if (r.status === 'ok') say(`[lineWebhook] Webhook URL ใน LINE ถูกต้อง: ${r.to}`);
      else say(`[lineWebhook] ข้าม: ${r.reason}`);
    } catch (e) { say(`[lineWebhook] ${e.message}`, true); } finally { running = false; }
  };
  setTimeout(run, 30 * 1000).unref(); // รอ server/tunnel พร้อมก่อน
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = { syncOnce, startWebhookSync, reachable, PATH };
