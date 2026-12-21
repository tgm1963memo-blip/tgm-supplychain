'use strict';

// ยอดขาย Shop พระรามสาม จาก Choco POS (mybusiness.chococrm.com) — 2026-11-25, ผู้ใช้เลือก "login เข้าไปดึง"
// Choco ไม่มี API สาธารณะ: ใช้ API เดียวกับหน้า Backoffice (สำรวจด้วย scripts/choco-discover.js)
//   POST /Account/Login?version=2 {ProviderRef, BrandRef:'', Username, Password} → data.access_token (Bearer)
//   POST /order/list {Page, Limit, Filters:[from_dt, to_dt], Ordering} → data.data_list[], data.total_page
// ยอดขาย = บิลสถานะ 9 (ชำระแล้ว) · ตัด 2 (ยกเลิก/ค้าง) และ 11 (void) · จัดวันตามเวลาเปิดบิล (เวลาไทย)
// บัญชีนี้มีร้านเดียว "TGM SHOP RAMA3" เริ่มใช้ Choco 27 พ.ค. 2569 — ช่วงก่อนหน้านั้นไม่มีข้อมูล (covered=false)
// ถ้า API เปลี่ยน/ล็อกอินไม่ได้ จะโยน error ให้ผู้เรียกใช้ยอดในระบบแทน (รายงานยังส่งได้)

const BASE = 'https://crmpos-bo-api.azurewebsites.net/backoffice/v1.0';
const PROVIDER_REF = 'PVnOkoGcuwKO51'; // ค่าคงที่ของหน้า mybusiness.chococrm.com (ส่งตอนล็อกอินทุกครั้ง)
const CHOCO_START = '2026-05-27';
const DONE = 9;

const configured = () => !!(process.env.CHOCO_EMAIL && process.env.CHOCO_PASSWORD);

async function call(path, body, token) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  let j = null;
  try { j = await res.json(); } catch { /* ไม่ใช่ JSON */ }
  if (!res.ok || !j || j.status !== 'success') {
    const msg = j?.error?.locale?.['th-th']?.title || j?.error?.system || `HTTP ${res.status}`;
    throw new Error(`Choco ${path}: ${msg}`);
  }
  return j.data;
}

async function login() {
  const d = await call('/Account/Login?version=2', {
    ProviderRef: PROVIDER_REF, BrandRef: '', Username: process.env.CHOCO_EMAIL, Password: process.env.CHOCO_PASSWORD,
  });
  if (!d?.access_token) throw new Error('Choco: ล็อกอินแล้วไม่ได้ access token');
  return d.access_token;
}

// วันที่เวลาไทย (YYYY-MM-DD) ของเวลา UTC จาก API
const thDate = (iso) => new Date(new Date(iso).getTime() + 7 * 3600e3).toISOString().slice(0, 10);

// ยอดบิลชำระแล้วใน Choco ช่วง from..to (YYYY-MM-DD รวมทั้งสองวัน) → { total, bills, covered }
async function chocoTotal(token, from, to) {
  if (to < CHOCO_START) return { total: 0, bills: 0, covered: false };
  let total = 0, bills = 0;
  for (let page = 1; page <= 500; page++) {
    const d = await call('/order/list', {
      Page: page, Limit: 100,
      // ขอเผื่อหน้า/หลัง 1 วัน (ตัวกรองของ API อาจเป็นเวลา UTC) แล้วกรองวันไทยเองด้านล่าง
      Filters: [{ Key: 'from_dt', Value: `${shiftDay(from, -1)} 00:00:00` }, { Key: 'to_dt', Value: `${shiftDay(to, 1)} 23:59:59` }],
      Ordering: [{ Seq: 1, Key: 'created_dt', Direction: 'asc' }],
    }, token);
    for (const o of d.data_list || []) {
      if (o.order_status !== DONE || !o.opened_time) continue;
      const day = thDate(o.opened_time);
      if (day < from || day > to) continue;
      total += Number(o.total) || 0;
      bills++;
    }
    if (page >= (d.total_page || 1)) break;
  }
  return { total, bills, covered: from >= CHOCO_START };
}

// ยอด Shop พระรามสามช่วง from..to (2026-12-19): ก่อนวันสลับใช้ Bplus หน้าร้านย้อนหลัง (lib/rama3History.js) ตั้งแต่วันสลับใช้ Choco
// วันสลับ = วันถัดจากวันสุดท้ายในไฟล์ Bplus (2026-12-21: ร้านใช้ Bplus ถึง 31 ส.ค. 2569 · Choco 27 พ.ค.–31 ส.ค. แทบไม่มีบิล) แต่ไม่ก่อน CHOCO_START
// → { total, bills, covered, sources } · token = null ได้ถ้าทั้งช่วงอยู่ก่อน Choco (ไม่ต้องล็อกอิน) · covered = มีข้อมูลครบทั้งช่วง
function posSwitch() {
  const last = require('./rama3History').load().last;
  const next = last ? shiftDay(last, 1) : CHOCO_START;
  return next > CHOCO_START ? next : CHOCO_START;
}
const needsChoco = (to) => to >= posSwitch();
async function salesTotal(token, from, to) {
  let total = 0, bills = 0, covered = true;
  const sources = [];
  const sw = posSwitch();
  if (from < sw) {
    const h = require('./rama3History').salesTotal(from, to < sw ? to : shiftDay(sw, -1));
    total += h.total; bills += h.bills; covered = covered && h.covered;
    sources.push('bplus');
  }
  if (needsChoco(to)) {
    if (!token) throw new Error('ช่วงนี้ต้องใช้ Choco แต่ยังไม่ได้ล็อกอิน');
    const c = await chocoTotal(token, from > sw ? from : sw, to);
    total += c.total; bills += c.bills;
    sources.push('choco');
  }
  return { total, bills, covered, sources };
}
// ล็อกอิน Choco เฉพาะเมื่อมีช่วงที่ต้องใช้ (ช่วงย้อนหลังล้วนใช้ Bplus ได้แม้ไม่ได้ตั้งบัญชี Choco)
async function tokenFor(ranges) {
  if (!ranges.some((r) => needsChoco(r.to))) return null;
  if (!configured()) throw Object.assign(new Error('ยังไม่ได้ตั้งบัญชี Choco POS'), { noChoco: true });
  return login();
}
const sourceNote = (srcs) => {
  const s = new Set(srcs.flat());
  return [s.has('choco') && 'Choco POS', s.has('bplus') && 'Bplus หน้าร้าน (ย้อนหลัง)'].filter(Boolean).join(' + ');
};

function shiftDay(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// แทนยอดแถว Shop พระรามสาม ในรายงานด้วยยอด Choco (rep จาก lib/weeklySalesReport.js) — แก้ rep ในที่ แล้วคืน rep
// ปีที่ไม่มีข้อมูลหน้าร้านครบช่วง ใช้ยอดในระบบเดิมพร้อมหมายเหตุ · ดึงไม่ได้ = คงยอดเดิม + หมายเหตุสาเหตุ
// (2026-12-19) ช่วงก่อน Choco ใช้ยอด Bplus หน้าร้านย้อนหลังแทนยอดในระบบ · ไม่ได้ตั้งบัญชี Choco = ใช้ได้เฉพาะช่วงย้อนหลังล้วน
async function applyChocoToReport(rep) {
  const r = (rep.shops || []).find((s) => s.channel === 'shop_rama3');
  if (!r) return rep;
  try {
    const want = [{ key: 'ty', from: rep.from, to: rep.to, name: 'ปีนี้' }, { key: 'ly', from: rep.ly_from, to: rep.ly_to, name: 'ปีก่อน' }];
    let token = null, noChoco = false;
    try { token = await tokenFor(want); } catch (e) { if (!e.noChoco) throw e; noChoco = true; }
    const notes = [], srcs = [];
    let bills = 0;
    for (const w of want) {
      if (noChoco && needsChoco(w.to)) { notes.push(`${w.name}ใช้ยอดในระบบ (ยังไม่ได้ตั้งบัญชี Choco POS)`); continue; }
      const t = await salesTotal(token, w.from, w.to);
      if (!t.covered) { notes.push(`${w.name}ใช้ยอดในระบบ (ไม่มีข้อมูลหน้าร้านช่วงนี้)`); continue; }
      r[w.key] = t.total; srcs.push(t.sources);
      if (w.key === 'ty') bills = t.bills;
    }
    r.note = `${sourceNote(srcs) || 'ยอดในระบบ'}${srcs.length ? ` ${bills.toLocaleString('en-US')} บิล` : ''}${notes.length ? ` · ${notes.join(' · ')}` : ''}`;
    if (srcs.length) r.source = 'pos';
  } catch (e) {
    console.warn('[chocoPos]', e.message);
    r.note = `ยอดในระบบ — ดึง Choco ไม่ได้ (${String(e.message).slice(0, 60)})`;
  }
  return rep;
}

module.exports = { configured, login, salesTotal, chocoTotal, tokenFor, needsChoco, sourceNote, applyChocoToReport, CHOCO_START, posSwitch };
