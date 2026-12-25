'use strict';

// รายงาน LINE รายสัปดาห์ 2 ฉบับ (2026-12-18, ผู้ใช้ขอ) — ใช้การจัดกลุ่มลูกค้าชุดเดียวกับรายงานรายวัน (lib/dailySalesReport.js)
// แต่แยกเป็น 2 ฉบับ ส่งเข้ากลุ่มไลน์คนละกลุ่ม:
//   shop = ร้านค้าทั่วไป (ประเภท ร้านค้าทั่วไป/เอเย่น/ซุปเปอร์ รายกลุ่ม) + Shop โรงงาน / Online / Shop พระรามสาม
//   mt   = ห้าง: ขายขาด / ฝากขาย / ฝากขาย-ใบกำกับ รายห้าง
// 4 คอลัมน์ (2026-12-19): สัปดาห์นี้ (จันทร์–อาทิตย์ที่ผ่านมา) / สัปดาห์ก่อน / ช่วงวันที่เดียวกันเดือนก่อน / ช่วงวันที่เดียวกันปีก่อน · รูปเดียวแม้คร่อมเดือน
// กติกายอดอยู่ใน lib/masterGroupSales.js (ชุดเดียวกับรายวัน) · ตั้งค่าแถวที่ db/data/weekly-group-config.json
// Shop โรงงานอยู่ใน Bplus (ไม่อยู่ในยอด Express ของรายวัน) → แถว Shop ใช้หมวดของระบบแบบรายงานรายสัปดาห์เดิม (lib/weeklySalesReport.js shopTotals)
// และลูกค้าที่นับในแถว Shop แล้วจะไม่นับซ้ำในแถวมาสเตอร์
// Online (by_master, 2026-12-23): ยึดกลุ่มในมาสเตอร์และกติกายอดเดียวกับรายวัน/ไฟล์ฝ่ายขาย (รวม TSS-NV + IT/IV ไม่รวม Bplus)
// หมวด online ของระบบใช้เฉพาะลูกค้าที่ยังไม่อยู่ในมาสเตอร์

const fs = require('fs');
const path = require('path');
const mgs = require('./masterGroupSales');
const execCh = require('./execChannel');
const { shortRange } = require('./dailySalesReport');

const CONFIG_PATH = path.join(__dirname, '..', 'db', 'data', 'weekly-group-config.json');
const loadConfig = () => JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const SIDES = ['shop', 'mt'];
const ZERO = 0.005;

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// สัปดาห์ล่าสุดที่จบแล้ว: จันทร์–อาทิตย์ ก่อนวัน today (ส่งวันจันทร์ = สัปดาห์ก่อน · เรียกวันอาทิตย์ = สัปดาห์ก่อนหน้านั้น)
function weeklyRange(today = new Date()) {
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const sun = new Date(t);
  sun.setDate(t.getDate() - (t.getDay() || 7));
  const mon = new Date(sun);
  mon.setDate(sun.getDate() - 6);
  return { from: ymd(mon), to: ymd(sun) };
}

// ยอดของลูกค้าในหมวด Shop ของระบบ (ไม่รวม CONSI / TSS-NV — กติกาเดียวกับ weeklySalesReport shopTotals) → Map<code, บาท>
function shopSales(db, from, to) {
  const { yearSources } = require('../routes/dashboardExec');
  const src = yearSources(Number(from.slice(0, 4)));
  const cos = Object.keys(src).filter((c) => src[c] !== 'CONSI' && src[c] !== 'TSSNV');
  const out = new Map();
  for (const r of db.prepare(`SELECT cust_code, SUM(amount) AS a FROM invoice_sales_daily
    WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ? GROUP BY cust_code`).all(JSON.stringify(cos), from, to)) {
    if (!mgs.isExcludedCustomer(r.cust_code)) out.set(r.cust_code, (out.get(r.cust_code) || 0) + (Number(r.a) || 0));
  }
  return out;
}

function makeContext(db, cfg) {
  const classify = mgs.classifier(db);
  const meta = execCh.customerMeta(db);
  const consiCodes = new Set(db.prepare(`SELECT DISTINCT cust_code FROM invoice_sales_monthly WHERE company = 'CONSI'`).all().map((r) => r.cust_code));
  const chCache = new Map();
  const chOf = (code) => {
    if (!chCache.has(code)) chCache.set(code, execCh.channelOf(meta, code, consiCodes.has(code)));
    return chCache.get(code);
  };
  const excluded = new Set((cfg.exclude || []).map((x) => `${x.type}|${mgs.clean(x.group)}`));
  // ประเภทในมาสเตอร์ → { side, section } (ประเภทที่ไม่อยู่ในฉบับใด = ไม่นับ เช่น ค่าใส้กรอก / ชิม-แถม)
  const sectionOf = (type) => {
    for (const side of SIDES) {
      const t = (cfg.sides[side].types || []).find((x) => x.match.includes(type));
      if (t) return { side, section: t.label };
    }
    return null;
  };
  const place = (code) => {
    const c = classify(code);
    const s = sectionOf(c.type);
    return s && !excluded.has(`${s.section}|${c.group}`) ? { ...c, ...s } : null;
  };
  return { classify, chOf, place };
}

// รวมยอดช่วงหนึ่งของฉบับ side → Map<section, Map<row label, บาท>> + รายการรหัสที่ยังไม่อยู่ในมาสเตอร์
function collect(db, cfg, ctx, side, { from, to }) {
  const sc = cfg.sides[side];
  const shopRows = new Map((sc.shops || []).filter((s) => !s.by_master).map((s) => [s.channel, s.label]));
  const masterRows = new Map((sc.shops || []).filter((s) => s.by_master).map((s) => [s.channel, s.label]));
  const acc = new Map();
  const add = (section, label, amount) => {
    if (!acc.has(section)) acc.set(section, new Map());
    const g = acc.get(section);
    g.set(label, (g.get(label) || 0) + amount);
  };
  const shopLabels = new Set([...shopRows.values(), ...masterRows.values()]);
  const unknown = [];
  for (const [code, amount] of mgs.salesByCustomer(db, { from, to, consi: true, feeDocs: cfg.fee_docs !== false })) {
    const p = ctx.place(code);
    if (!p || p.side !== side) continue;
    if (shopRows.has(ctx.chOf(code))) continue; // นับในแถว Shop ด้านล่าง
    // กลุ่มในมาสเตอร์ที่ชื่อตรงกับแถว Shop (เช่น "Online") รวมเข้าแถวนั้น ไม่แยกเป็นแถวซ้ำชื่อ
    const group = (!p.known && masterRows.get(ctx.chOf(code))) || p.group;
    if (shopLabels.has(group)) add(sc.shops_title, group, amount);
    else add(p.section, group, amount);
    if (!p.known && Math.abs(amount) >= ZERO) unknown.push({ code, group, amount });
  }
  if (shopRows.size) {
    for (const [code, amount] of shopSales(db, from, to)) {
      const label = shopRows.get(ctx.chOf(code));
      if (!label) continue;
      const p = ctx.place(code);
      if (p && p.side !== side) continue; // มาสเตอร์จัดเป็นห้าง → นับในฉบับห้าง
      add(sc.shops_title, label, amount);
    }
  }
  return { acc, unknown };
}

// คอลัมน์เทียบ (2026-12-19, ผู้ใช้ขอ 4 คอลัมน์): สัปดาห์นี้ / สัปดาห์ก่อน / ช่วงเดียวกันเดือนก่อน / ช่วงเดียวกันปีก่อน
const COLS = ['week', 'prev_week', 'prev_month', 'prev_year'];
const COL_NAMES = { week: 'สัปดาห์นี้', prev_week: 'สัปดาห์ก่อน', prev_month: 'เดือนก่อน', prev_year: 'ปีก่อน' };
const parseYmd = (s) => new Date(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
const addDays = (s, n) => { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); };
// เลื่อนเดือน/ปี วันที่เกินสิ้นเดือนปลายทางใช้วันสุดท้ายของเดือนนั้น (31 มี.ค. → 28/29 ก.พ. · 29 ก.พ. → 28 ก.พ.)
function shiftMonths(s, n) {
  const y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)) - 1 + n, d = Number(s.slice(8, 10));
  const last = new Date(y, m + 1, 0).getDate();
  return ymd(new Date(y, m, Math.min(d, last)));
}
function compareRanges({ from, to }) {
  return {
    week: { from, to },
    prev_week: { from: addDays(from, -7), to: addDays(to, -7) },
    prev_month: { from: shiftMonths(from, -1), to: shiftMonths(to, -1) },
    prev_year: { from: shiftMonths(from, -12), to: shiftMonths(to, -12) },
  };
}
// "7-13/12/69" · คร่อมเดือน "29/12/69-4/1/70"
function rangeLabel(from, to) {
  if (from.slice(0, 7) === to.slice(0, 7)) return shortRange(from, to);
  const one = (s) => `${Number(s.slice(8))}/${Number(s.slice(5, 7))}/${String(Number(s.slice(0, 4)) + 543).slice(2)}`;
  return `${one(from)}-${one(to)}`;
}
// แยกช่วงตามปี (salesByCustomer / yearSources ทำทีละปี) แล้วรวมผล
function splitByYear(from, to) {
  const out = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
    out.push({ from: y === Number(from.slice(0, 4)) ? from : `${y}-01-01`, to: y === Number(to.slice(0, 4)) ? to : `${y}-12-31` });
  }
  return out;
}
function collectRange(db, cfg, ctx, side, range) {
  const acc = new Map(), unknown = [];
  for (const r of splitByYear(range.from, range.to)) {
    const c = collect(db, cfg, ctx, side, r);
    for (const [sec, g] of c.acc) {
      if (!acc.has(sec)) acc.set(sec, new Map());
      const a = acc.get(sec);
      for (const [label, v] of g) a.set(label, (a.get(label) || 0) + v);
    }
    unknown.push(...c.unknown);
  }
  return { acc, unknown };
}

const zeroCols = () => Object.fromEntries(COLS.map((k) => [k, 0]));
const anyNonZero = (v) => COLS.some((k) => Math.abs(v[k]) >= ZERO);

function buildPart(db, cfg, ctx, side, { from, to }) {
  const sc = cfg.sides[side];
  const ranges = compareRanges({ from, to });
  const got = Object.fromEntries(COLS.map((k) => [k, collectRange(db, cfg, ctx, side, ranges[k])]));
  const order = [...(sc.types || []).map((t) => t.label), ...(sc.shops ? [sc.shops_title] : [])];
  const sections = order.map((title) => {
    const maps = Object.fromEntries(COLS.map((k) => [k, got[k].acc.get(title) || new Map()]));
    const fixed = title === sc.shops_title ? sc.shops.map((s) => s.label) : [];
    const labels = [...new Set([...fixed, ...COLS.flatMap((k) => [...maps[k].keys()])])];
    const rows = labels.map((label) => ({ label, v: Object.fromEntries(COLS.map((k) => [k, maps[k].get(label) || 0])), ...(fixed.includes(label) ? { fixed: true } : {}) }))
      .filter((r) => r.fixed || anyNonZero(r.v));
    // แถว Shop เรียงตามที่ตั้งไว้ · แถวมาสเตอร์เรียงยอดสัปดาห์นี้มากไปน้อย
    if (!fixed.length) rows.sort((a, b) => b.v.week - a.v.week || b.v.prev_week - a.v.prev_week);
    const total = zeroCols();
    for (const r of rows) for (const k of COLS) total[k] += r.v[k];
    return { title, rows, total, ...(fixed.length ? { shops: true } : {}) };
  }).filter((s) => s.shops || s.rows.some((r) => anyNonZero(r.v)));
  const total = zeroCols();
  for (const s of sections) for (const k of COLS) total[k] += s.total[k];
  return {
    from, to, label: rangeLabel(from, to), ranges,
    columns: COLS.map((k) => ({ key: k, name: COL_NAMES[k], label: rangeLabel(ranges[k].from, ranges[k].to) })),
    sections, total, unknown: got.week.unknown.sort((a, b) => b.amount - a.amount),
  };
}

// → { report, side, title, from, to, parts: [1 ส่วน], empty } · parts คงเป็น array ให้ตัวส่ง/ตัวอย่างใช้รูปแบบเดียวกับรายวัน
function buildWeeklyGroupReport(db, { from, to, side }) {
  if (!SIDES.includes(side)) throw Object.assign(new Error('ฉบับต้องเป็น shop หรือ mt'), { status: 400 });
  const cfg = loadConfig();
  const ctx = makeContext(db, cfg);
  const parts = [buildPart(db, cfg, ctx, side, { from, to })];
  return {
    report: `weekly_${side}`, side, title: cfg.sides[side].title, from, to, parts,
    empty: parts.every((p) => Math.abs(p.total.week) < ZERO), generated_at: new Date().toISOString(),
  };
}

// Shop พระรามสาม: แทนด้วยยอดหน้าร้านทุกคอลัมน์ — ตั้งแต่ 27 พ.ค. 2569 จาก Choco POS ก่อนหน้านั้นจาก Bplus หน้าร้านย้อนหลัง (lib/chocoPos.js salesTotal)
// แก้ rep ในที่ · ไม่ได้ตั้งบัญชี Choco / ดึงไม่ได้ / ไม่มีข้อมูลหน้าร้าน = ยอดในระบบพร้อมหมายเหตุ
async function applyChocoToGroupReport(rep, choco = require('./chocoPos')) {
  if (rep.side !== 'shop') return rep;
  const cfg = loadConfig();
  const target = (cfg.sides.shop.shops || []).find((s) => s.choco);
  if (!target) return rep;
  const rowsOf = (p) => p.sections.flatMap((s) => (s.shops ? s.rows.filter((r) => r.label === target.label).map((r) => ({ s, r })) : []));
  const notes = new Set(), srcs = [];
  try {
    let token = null, noChoco = false;
    try { token = await choco.tokenFor(rep.parts.flatMap((p) => COLS.map((k) => p.ranges[k]))); } catch (e) { if (!e.noChoco) throw e; noChoco = true; }
    for (const p of rep.parts) {
      for (const { s, r } of rowsOf(p)) {
        for (const k of COLS) {
          const rg = p.ranges[k];
          if (noChoco && choco.needsChoco(rg.to)) { notes.add(`${COL_NAMES[k]}ใช้ยอดในระบบ (ยังไม่ได้ตั้งบัญชี Choco POS)`); continue; }
          const c = await choco.salesTotal(token, rg.from, rg.to);
          if (!c.covered) { notes.add(`${COL_NAMES[k]}ใช้ยอดในระบบ (ไม่มีข้อมูลหน้าร้านช่วงนี้)`); continue; }
          const d = c.total - r.v[k];
          r.v[k] = c.total; s.total[k] += d; p.total[k] += d;
          srcs.push(c.sources);
        }
        if (srcs.length) r.source = 'pos';
      }
    }
    rep.choco_note = `Shop พระรามสามใช้ยอด${choco.sourceNote(srcs) || 'ในระบบ'}${notes.size ? ` · ${[...notes].join(' · ')}` : ''}`;
  } catch (e) {
    console.warn('[weeklyGroupReport] choco:', e.message);
    rep.choco_note = `Shop พระรามสามใช้ยอดในระบบ (ดึง Choco ไม่ได้: ${String(e.message).slice(0, 60)})`;
  }
  return rep;
}

module.exports = { buildWeeklyGroupReport, applyChocoToGroupReport, weeklyRange, compareRanges, loadConfig, SIDES, COLS };
