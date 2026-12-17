'use strict';

// Excel สิ้นเดือน 2 ไฟล์ (2026-12-16, ผู้ใช้ขอ — แทนไฟล์ที่ฝ่ายขายทำมือ) ส่งเป็นลิงก์ในไลน์ (lib/lineWeeklyReport.js prepareMonthly)
//   ยอดขายเดือน….xlsx      สรุปบาท · รายลูกค้า · เทียบปี · คุณหวาน · Online
//   ยอดขายกิโลเดือน….xlsx  สรุปกิโล · สรุปตามสินค้า · รายสินค้า×ลูกค้า · ใบลดหนี้ · ตรวจตัวแปลง
// บาท: lib/masterGroupSales.js (ไม่รวม CONSI ยอดสั่ง / ชิม-แถม · นับพนักงาน, อื่น และโลตัส TSS ตามไฟล์เดิม)
// กิโล: (จำนวนขาย − ลดหนี้) × ตัวแปลงต่อสินค้า (db/data/monthly-report-kg-factors.json) · สินค้าที่ไม่มีตัวแปลงใช้ lib/lineWeight.js และลงแผ่นตรวจ
// เดือนเก่าในแผ่น เทียบปี ใช้ตัวเลขตามไฟล์ฝ่ายขาย (monthly-report-history.json) เดือนที่รายงานและเดือนหลังจากนั้นคำนวณจากระบบ
// ห้ามใส่ต้นทุน/กำไร: ลิงก์เปิดได้โดยไม่ต้องล็อกอิน และข้อมูลทุนให้เฉพาะ admin
// ทุกสูตรเขียนผลลัพธ์กำกับไว้ด้วย — โปรแกรมดูไฟล์ในมือถือไม่คำนวณสูตรเอง

const fs = require('fs');
const path = require('path');
const mgs = require('./masterGroupSales');

const DATA = path.join(__dirname, '..', 'db', 'data');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return d; throw e; } };
const loadFactors = () => readJson('monthly-report-kg-factors.json', { factors: {} }).factors;
const loadHistory = () => readJson('monthly-report-history.json', { months: {} }).months;

const MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const monthTitle = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${Number(ym.slice(0, 4)) + 543}`;
const lastDay = (ym) => `${ym}-${String(new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate()).padStart(2, '0')}`;

// ── แถวของแผ่น เทียบปี (ลำดับและป้ายตามไฟล์เดิม) — groups = กลุ่มลูกค้าในมาสเตอร์ไฟล์ (ไม่ระบุ = ชื่อเดียวกับ label)
const SHOPS = [
  { label: 'ร้านค้าทั่วไป', groups: ['ร้านค้าทั่วไป', 'ออกบูธ'] }, { label: 'เบเกอรี่' }, { label: 'Online' }, { label: 'เอเย่น' }, { label: 'ไดเร็คเซลส์' },
  { label: 'Makro TSS', groups: ['Makro TSS', 'Makro TGM', 'Makro'] },
];
const MALL_BAKERY = ['โลตัส/เบเกอรี่', 'Tops/เบเกอรี่', 'อิออน/เบเกอรี่', 'เดอะมอลล์/เบเกอรี่', 'Makro/เบเกอรี่', 'วิลล่า/เบเกอรี่', 'บิ๊กซี/เบเกอรี่', 'สห ลอว์สัน/เบเกอรี่'].map((label) => ({ label }));
const MALLS = [
  ...['เซ็นทรัล ฟุ้ด กรุ๊ป', 'Tops Central Food Wholsale', 'บิ๊กซี เข้าศูนย์กระจาย', 'บิ๊กซี', 'วัน แบงค็อก มิตซูโคชิ จำกัด', 'อิออน'].map((label) => ({ label })),
  { label: 'โลตัส TSS', groups: ['โลตัส TSS', 'โลตัส TGM', 'โลตัส'] },
  ...['ตันตราภัณฑ์', 'ซี.เจ', 'สห ลอว์สัน', 'วิลล่า', 'วิลล่า/ศูนย์กระจาย', 'เดอะมอลล์', 'ไอคอนสยาม', 'ยูเอฟเอ็ม ฟูจิ', 'สินทรัพย์ก้าวหน้า', 'ฟู้ดแลนด์ซุปเปอร์มาร์เก็ต จำกัด',
    'ห้างหุ้นส่วนจำกัด ภูเก็ตโกรเซอรี่', 'สุวรรณชาด', 'ซุปเปอร์ชีป', 'สหไทย ซูเปอร์ จำกัด', 'สยามวิชโก้', 'ซีพี ออลล์ จำกัด (มหาชน)'].map((label) => ({ label })),
];
const OTHER = { key: 'other', label: 'กลุ่มอื่นที่ยังไม่มีแถว' };
const MISC = [{ label: 'TGM' }, { label: 'พนักงาน' }, { label: 'ได้รายเบ็ดเตล็ด/บริหารจัดการ', groups: ['ได้รายเบ็ดเตล็ด/บริหารจัดการ', 'รายได้อื่น'] }];
const AFTER = [{ label: 'ไทย-เยอรมัน' }, { label: 'Shop/ใบกำกับ' }];
// แถวย่อยรายสาขา (รวมอยู่ในแถวกลุ่มข้างบนแล้ว) — รหัสลูกค้าเทียบ พ.ย. 2569 ตรงกับไฟล์ฝ่ายขายแล้ว
const MALL_BRANCHES = [
  { label: 'emporium', codes: ['30-DC-0007', '30-MZ-0007', '30-NC-0008', '30-MC-0007'] },
  { label: 'emquatier', codes: ['30-DC-0014', '30-MZ-0014', '30-NC-0012', '30-MC-0014'] },
  { label: 'paragon', codes: ['30-DC-0011', '30-MZ-0011', '30-NC-0011', '30-MC-0011'] },
];
const HAVI = [
  { label: '37ฮาวี ลอจิสติกส์ (ประเทศไทย) จำกัด (oishi)', codes: ['30-LA-0037'] },
  { label: '38ฮาวี ลอจิสติกส์ (ประเทศไทย) จำกัด (subway)', codes: ['30-LA-0038'] },
  { label: '39ฮาวี ลอจิสติกส์ (ประเทศไทย) จำกัด (Mcthai)', codes: ['30-LA-0039'] },
];
const SHOP_FRONT = { label: 'Shopหน้าร้าน' };
for (const r of [SHOPS, MALL_BAKERY, MALLS, MISC, AFTER, MALL_BRANCHES, HAVI, [SHOP_FRONT]].flat()) r.key = r.label;
const GROUP_ROWS = [...SHOPS, ...MALL_BAKERY, ...MALLS, ...MISC, ...AFTER];
const HISTORY_ROWS = [...GROUP_ROWS, ...MALL_BRANCHES, ...HAVI, SHOP_FRONT];
const rowOfGroup = new Map(GROUP_ROWS.flatMap((r) => (r.groups || [r.label]).map((g) => [mgs.clean(g), r.key])));
const rowOfCode = new Map([...MALL_BRANCHES, ...HAVI].flatMap((r) => r.codes.map((c) => [c, r.key])));

// ประเภทในมาสเตอร์ → ประเภทในสรุป (เรียงตามไฟล์เดิม) · ชิม/แถม ไม่นับ
const TYPE_ORDER = ['ขายขาด', 'ค่าใส้กรอก', 'ฝากขาย', 'ฝากขาย/ใบกำกับ', 'ร้านค้าทั่วไป', 'อื่น'];
const TYPE_ALIAS = { ห้าง: 'ขายขาด', เอเย่น: 'ร้านค้าทั่วไป', ซุปเปอร์: 'ร้านค้าทั่วไป' };
const typeOf = (t) => (/^ชิม/.test(t) ? null : TYPE_ALIAS[t] || t);

// ── กิโล ────────────────────────────────────────────────────────────────────
const KG_FACTOR_UNIT = 'กิโลกรัม';
// ไม่นับกิโลตามไฟล์ฝ่ายขาย (2026-12-17, ผู้ใช้สั่ง): 60094 EXTRA..(MIX รวม)สไลด์ — พ.ย. 2569 ขาย 30-TGM-002 60 กก. ฝ่ายขายไม่นับ
const KG_EXCLUDED_SKUS = new Set(['60094']);
// บรรทัดขาย/ลดหนี้ → { unit, qty, factor, source } หรือ null = ไม่นับกิโล (ค่าบริการ/ของแถม/วัสดุ/ยังไม่รู้น้ำหนัก)
// ไฟล์ฝ่ายขายนับสินค้านั้นเป็นกิโลกรัม แต่บิลขายเป็นแพ็ค (ชั่งน้ำหนักจริง เช่น 20099) → ใช้น้ำหนักจริงในหน่วยฐาน (qty_base)
function kgConverter(db) {
  const factors = loadFactors();
  const { lineWeights, loadWeights, KG_UNIT_RE } = require('./lineWeight');
  const lw = lineWeights(db), weights = loadWeights();
  return (r) => {
    const f = factors[r.sku];
    if (f) {
      const base = f[0] === KG_FACTOR_UNIT && f[1] === 1 && !KG_UNIT_RE.test(r.unit_code || '');
      return { unit: f[0], qty: base ? r.qty_base : r.qty, factor: f[1], source: 'file' };
    }
    if (/^500(0[1-7]|1[12])$/.test(r.sku)) return null; // ค่าวัสดุ / ส่วนลดส่งเสริมการขาย (50012) ฯลฯ — หน่วยเป็น กก. แต่ไม่ใช่สินค้า
    if (KG_EXCLUDED_SKUS.has(r.sku)) return null;
    const kg = r.qty ? lw.lineKg(r, weights) : null;
    return kg == null ? null : { unit: r.unit_code, qty: r.qty, factor: kg / r.qty, source: 'system' };
  };
}

// รายสินค้า × ลูกค้า ของเดือน → { lines, unknown } · returned = จำนวนลดหนี้
function kgLines(db, ym, classify) {
  const conv = kgConverter(db);
  const params = [JSON.stringify(mgs.companiesOf(Number(ym.slice(0, 4)))), `${ym}-01`, lastDay(ym)];
  const acc = new Map(), unknown = new Map();
  const put = (r, field) => {
    if (mgs.isExcludedCustomer(r.cust_code)) return; // ST-001/ST-002 ไม่ใช่รายได้ (2026-12-17) — ไม่นับกิโลด้วย
    const c = classify(r.cust_code), type = typeOf(c.type);
    if (!type) return;
    const k = conv(r);
    if (!k || k.source === 'system') {
      const uk = `${r.sku}|${r.unit_code}`;
      const u = unknown.get(uk) || { sku: r.sku, unit: r.unit_code, sold: 0, returned: 0, factor: null };
      u[field] += r.qty;
      if (k) u.factor = k.factor;
      unknown.set(uk, u);
      if (!k) return;
    }
    const key = `${r.sku}\u0001${r.cust_code}\u0001${k.unit}`;
    const l = acc.get(key) || { sku: r.sku, cust: r.cust_code, unit: k.unit, sold: 0, returned: 0, factor: k.factor, type, group: c.group };
    l[field] += k.qty;
    acc.set(key, l);
  };
  const q = (t) => db.prepare(`SELECT cust_code, sku, unit_code, SUM(qty) AS qty, SUM(qty_base) AS qty_base FROM ${t}
    WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ? GROUP BY cust_code, sku, unit_code`).all(...params);
  // '(none)' = เอกสารไม่มีรหัสลูกค้า ไม่มียอดบาท — ไฟล์ฝ่ายขายไม่นับ
  for (const r of q('sales_lines_daily')) if (r.cust_code !== '(none)') put(r, 'sold');
  for (const r of q('sales_return_lines')) put(r, 'returned');
  return { lines: [...acc.values()].map((l) => ({ ...l, kg: (l.sold - l.returned) * l.factor })), unknown: [...unknown.values()] };
}

// ── ยอดของเดือนหนึ่งตามแถวใน เทียบปี → { key: [บาท, กิโล] } ──────────────────────────
function rowsOf(baht, lines, classify) {
  const m = {};
  const put = (code, i, v) => {
    const c = classify(code);
    if (!typeOf(c.type)) return;
    (m[rowOfGroup.get(c.group) || OTHER.key] ||= [0, 0])[i] += v;
    if (rowOfCode.has(code)) (m[rowOfCode.get(code)] ||= [0, 0])[i] += v;
  };
  for (const [code, v] of baht) put(code, 0, v);
  for (const l of lines) put(l.cust, 1, l.kg);
  return m;
}

// เดือนที่ต้องคำนวณจากระบบเมื่อรายงานเดือน ym (ที่เหลือใช้ตามไฟล์ประวัติ)
function liveMonths(ym, history = loadHistory()) {
  const y = Number(ym.slice(0, 4)), out = [];
  for (const yy of [y - 1, y]) for (let m = 1; m <= 12; m++) {
    const x = `${yy}-${String(m).padStart(2, '0')}`;
    if (x === ym || (x < ym && !history[x])) out.push(x);
  }
  return out;
}

// → ข้อมูลทั้งหมดของรายงาน (ยังไม่สร้างไฟล์) · shop = { 'YYYY-MM': ยอด Shop หน้าร้านจาก Choco }
function buildMonthlyData(db, ym, { shop = {}, history = loadHistory() } = {}) {
  const classify = mgs.classifier(db);
  const nameMap = (t) => new Map(db.prepare(`SELECT code, name FROM ${t}`).all().map((r) => [r.code, r.name]));
  const months = { ...history };
  let baht, kg;
  for (const m of liveMonths(ym, history)) {
    const b = mgs.salesByCustomer(db, { from: `${m}-01`, to: lastDay(m) });
    const k = kgLines(db, m, classify);
    months[m] = rowsOf(b, k.lines, classify);
    if (shop[m] != null) months[m][SHOP_FRONT.key] = [shop[m], null];
    if (m === ym) { baht = b; kg = k; }
  }
  const names = nameMap('customers');
  const customers = [];
  for (const [code, amount] of baht) {
    const c = classify(code), type = typeOf(c.type);
    if (!type || Math.abs(amount) < 0.005) continue;
    customers.push({ code, name: names.get(code) || '', amount, group: c.group, type, known: c.known });
  }
  customers.sort((a, b) => b.amount - a.amount);
  const returns = db.prepare(`SELECT * FROM sales_return_lines WHERE company IN (SELECT value FROM json_each(?)) AND d >= ? AND d <= ?
    ORDER BY d, doc_num, CAST(seq_num AS INTEGER)`).all(JSON.stringify(mgs.companiesOf(Number(ym.slice(0, 4)))), `${ym}-01`, lastDay(ym));
  return { ym, title: monthTitle(ym), months, customers, kg, returns, names, skuName: nameMap('products'),
    total: sum(customers.map((c) => c.amount)), totalKg: sum(kg.lines.map((l) => l.kg)) };
}

// ── เขียน Excel ───────────────────────────────────────────────────────────────
const THIN = { style: 'thin', color: { argb: 'FFBFC6D4' } };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };
const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const HEAD = { font: { bold: true }, bg: fill('FFD9E2F3') }, SUB = { font: { bold: true }, bg: fill('FFD8F0D0') };
const FONT = { name: 'Calibri', size: 11 };
const NOTE = { ...FONT, italic: true, color: { argb: 'FF646887' }, size: 10 }, TITLE = { ...FONT, bold: true, size: 14 };
const N2 = '#,##0.00;[Red]-#,##0.00', PCT = '0.00%;[Red]-0.00%', FACTOR = 'General';
const colName = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const fx = (formula, result) => ({ formula, result: result ?? '' });
function sum(a) { return a.reduce((x, y) => x + (y || 0), 0); }

function styleRow(row, n, { font, bg } = {}) {
  for (let c = 1; c <= n; c++) { const x = row.getCell(c); x.border = BORDER; x.font = { ...FONT, ...font }; if (bg) x.fill = bg; }
}
// ตารางธรรมดา: หัวเรื่อง · หมายเหตุ · หัวคอลัมน์ · ข้อมูล · แถวรวม — rows/totalRow เป็นฟังก์ชันได้รับเลขแถวแรกไว้เขียนสูตร
function table(ws, { title, note, headers, widths, rows, formats = {}, totalRow }) {
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  for (const [c, fmt] of Object.entries(formats)) ws.getColumn(Number(c)).numFmt = fmt;
  ws.addRow([title]).font = TITLE;
  if (note) ws.addRow([note]).font = NOTE;
  styleRow(ws.addRow(headers), headers.length, HEAD);
  const head = ws.rowCount, first = head + 1;
  const list = rows(first);
  for (const r of list) styleRow(ws.addRow(r), headers.length);
  const last = ws.rowCount;
  if (totalRow) styleRow(ws.addRow(totalRow((c, v) => (list.length ? fx(`SUM(${c}${first}:${c}${last})`, v) : 0))), headers.length, SUB);
  ws.views = [{ state: 'frozen', ySplit: head }];
  if (list.length) ws.autoFilter = { from: { row: head, column: 1 }, to: { row: last, column: headers.length } };
}

// สรุป ประเภท | กลุ่ม | ยอด พร้อมยอดรวมต่อประเภท
function summarySheet(ws, title, items, valueHead, note) {
  const by = new Map();
  for (const { type, group, v } of items) { const g = by.get(type) || by.set(type, new Map()).get(type); g.set(group, (g.get(group) || 0) + v); }
  const order = (t) => (TYPE_ORDER.includes(t) ? TYPE_ORDER.indexOf(t) : 99);
  [22, 42, 22].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ws.getColumn(3).numFmt = N2;
  ws.addRow([title]).font = TITLE;
  ws.addRow([note]).font = NOTE;
  styleRow(ws.addRow(['ประเภท', 'กลุ่มลูกค้า', valueHead]), 3, HEAD);
  const subs = [];
  let grand = 0;
  for (const t of [...by.keys()].sort((a, b) => order(a) - order(b))) {
    const rows = [...by.get(t)].filter(([, v]) => Math.abs(v) >= 0.0005).sort((a, b) => b[1] - a[1]);
    if (!rows.length) continue;
    const first = ws.rowCount + 1;
    rows.forEach(([g, v], i) => styleRow(ws.addRow([i ? null : t, g, v]), 3));
    const s = sum(rows.map((r) => r[1]));
    grand += s;
    styleRow(ws.addRow([`${t} รวม`, null, fx(`SUM(C${first}:C${ws.rowCount})`, s)]), 3, SUB);
    subs.push(`C${ws.rowCount}`);
  }
  styleRow(ws.addRow(['รวมทั้งหมด', null, subs.length ? fx(subs.join('+'), grand) : 0]), 3, SUB);
  ws.views = [{ state: 'frozen', ySplit: 3 }];
}

// แผ่น เทียบปี: 8 คอลัมน์ต่อเดือน (บาท 2 ปี, ต่าง, %, กิโล 2 ปี, ต่าง, %) + ยอดสะสมถึงเดือนที่รายงาน
// คืน { at: key แถว → { row, vals[m][o] }, col, M } · m = 0..11 เดือน, 12 = ยอดสะสม · o = 0 บาทปีก่อน, 1 บาทปีนี้, 4 กิโลปีก่อน, 5 กิโลปีนี้
function yoySheet(ws, d) {
  const Y = Number(d.ym.slice(0, 4)), M = Number(d.ym.slice(5, 7));
  const col = (m, o) => 3 + m * 8 + o;
  const LAST = col(12, 7);
  const upto = Array.from({ length: M }, (_, i) => i);
  ws.getColumn(1).width = 28; ws.getColumn(2).width = 40;
  for (let c = 3; c <= LAST; c++) ws.getColumn(c).width = (c - 3) % 4 === 3 ? 10 : 16;
  const r1 = ws.getRow(1);
  r1.getCell(1).value = 'ยอดขายประจำเดือน (ไม่รวม VAT)';
  styleRow(r1, LAST, HEAD);
  for (let m = 0; m <= 12; m++) {
    const c = r1.getCell(col(m, 0));
    ws.mergeCells(1, col(m, 0), 1, col(m, 7));
    c.value = m < 12 ? MONTHS[m] : `ยอดสะสม ${M} เดือน`;
    c.alignment = { horizontal: 'center' };
  }
  const heads = [Y + 542, Y + 543, 'ต่าง (บาท)', '%', `กิโล ปี ${Y + 542}`, `กิโล ปี ${Y + 543}`, 'ต่าง (กิโล)', '%'];
  let n = 2;
  const headRow = (a, b) => {
    const r = ws.getRow(n++);
    r.getCell(1).value = a; r.getCell(2).value = b;
    for (let m = 0; m <= 12; m++) heads.forEach((h, o) => { r.getCell(col(m, o)).value = h; });
    styleRow(r, LAST, HEAD);
  };
  const at = new Map();
  // cellOf(m, o) → { v, formula? } · v = null = ไม่มีข้อมูล (เว้นว่าง)
  const writeRow = (key, a, b, cellOf, isTotal) => {
    const r = ws.getRow(n), vals = [];
    r.getCell(1).value = a; r.getCell(2).value = b;
    styleRow(r, LAST, isTotal ? SUB : undefined);
    for (let m = 0; m <= 12; m++) {
      const v = vals[m] = {};
      for (const o of [0, 1, 4, 5]) {
        const c = r.getCell(col(m, o));
        c.numFmt = N2;
        const x = m < 12 || isTotal ? cellOf(m, o) : {
          v: upto.some((i) => vals[i][o] == null) ? null /* ขาดบางเดือน (กิโล Shop หน้าร้าน) = ไม่สรุป กันเทียบผิด */ : sum(upto.map((i) => vals[i][o])),
          formula: upto.map((i) => `${colName(col(i, o))}${n}`).join('+'),
        };
        v[o] = x.v;
        if (x.v != null) c.value = x.formula ? fx(x.formula, x.v) : x.v;
      }
      for (const o of [0, 4]) {
        if (v[o + 1] == null) continue;
        const A = `${colName(col(m, o))}${n}`, B = `${colName(col(m, o + 1))}${n}`, ly = v[o] || 0, dv = v[o + 1] - ly;
        const diff = r.getCell(col(m, o + 2)), pct = r.getCell(col(m, o + 3));
        diff.value = fx(`${B}-${A}`, dv); diff.numFmt = N2;
        pct.value = fx(`IF(${A}=0,"",(${B}-${A})/${A})`, ly ? dv / ly : ''); pct.numFmt = PCT;
      }
    }
    at.set(key, { row: n++, vals });
  };
  const line = (row, a = null) => writeRow(row.key, a, row.label, (m, o) => {
    const ym = `${o % 4 ? Y : Y - 1}-${String(m + 1).padStart(2, '0')}`;
    const mon = ym > d.ym ? null : d.months[ym];
    if (!mon) return { v: null };
    const x = mon[row.key];
    if (!x) return { v: row === SHOP_FRONT ? null : 0 };
    return { v: x[o < 2 ? 0 : 1] };
  });
  const total = (key, label, keys) => writeRow(key, label, null, (m, o) => {
    const rs = keys.map((k) => at.get(k)), rows = rs.map((r) => r.row), C = colName(col(m, o));
    const v = rs.every((r) => r.vals[m][o] == null) ? null : sum(rs.map((r) => r.vals[m][o]));
    const seq = rows.length > 2 && rows.every((x, i) => !i || x === rows[i - 1] + 1);
    return { v, formula: seq ? `SUM(${C}${rows[0]}:${C}${rows.at(-1)})` : rows.map((x) => `${C}${x}`).join('+') };
  }, true);

  headRow('ประเภท', 'กลุ่มลูกค้า');
  SHOPS.forEach((r, i) => line(r, i ? null : 'ขายขาด'));
  const mallRows = [...MALL_BAKERY, ...MALLS, ...(Object.values(d.months).some((m) => m[OTHER.key]) ? [OTHER] : [])];
  mallRows.forEach((r, i) => line(r, i ? null : 'ห้างทั้งหมด (ไม่รวมฝากขาย)'));
  total('malls', 'รวมห้างทั้งหมด', mallRows.map((r) => r.key));
  total('sale', 'รวมขายขาดทั้งหมด', [...SHOPS.map((r) => r.key), 'malls']);
  MISC.forEach((r) => line(r));
  total('misc', 'รวม', MISC.map((r) => r.key));
  total('all', 'รวมทั้งหมด', ['sale', 'misc']);
  AFTER.forEach((r) => line(r));
  total('grand', 'รวม + ไทย-เยอรมัน + Shop', ['all', ...AFTER.map((r) => r.key)]);
  n++;
  headRow('เดอะมอลล์ รายสาขา', '(รวมอยู่ในแถวข้างบนแล้ว)');
  MALL_BRANCHES.forEach((r) => line(r));
  total('mall_branches', 'รวม', MALL_BRANCHES.map((r) => r.key));
  n++;
  headRow('ฮาวี', '(รวมอยู่ในแถวข้างบนแล้ว)');
  HAVI.forEach((r) => line(r));
  total('havi', 'รวม', HAVI.map((r) => r.key));
  n++;
  headRow('Shop หน้าร้าน', '(ไม่รวมในยอดข้างบน)');
  line(SHOP_FRONT);
  const note = ws.getCell(n + 1, 1);
  note.value = 'หมายเหตุ: เดือนที่อยู่ในไฟล์เดิมของฝ่ายขายใช้ตัวเลขตามไฟล์ เดือนที่รายงานและเดือนหลังจากนั้นคำนวณจาก Express · Shop หน้าร้านมาจาก Choco POS ซึ่งไม่มีน้ำหนัก ช่องกิโลจึงว่าง';
  note.font = NOTE;
  ws.views = [{ state: 'frozen', xSplit: 2, ySplit: 2, topLeftCell: `${colName(col(M - 1, 0))}3` }];
  return { at, col, M };
}

// แผ่น คุณหวาน: ห้าง+Makro / ร้านค้า+เบเกอรี่ห้าง ต่อเดือน อ้างสูตรจากแผ่น เทียบปี
function khunWanSheet(ws, d, yoy) {
  const Y = Number(d.ym.slice(0, 4)), LAST = 27;
  ws.getColumn(1).width = 26;
  for (let c = 2; c <= LAST; c++) ws.getColumn(c).width = 16;
  ws.getCell(1, 1).value = 'ยอดขายประจำเดือน (ไม่รวม VAT)'; ws.getCell(1, 1).font = TITLE;
  const h1 = ws.getRow(2), h2 = ws.getRow(3), t = ws.getRow(6);
  styleRow(h1, LAST, HEAD); styleRow(h2, LAST, HEAD);
  h1.getCell(1).value = 'ประเภท';
  for (let m = 0; m <= 12; m++) {
    const c = 2 + m * 2;
    ws.mergeCells(2, c, 2, c + 1);
    h1.getCell(c).value = m < 12 ? MONTHS[m] : `ยอดสะสม ${yoy.M} เดือน`;
    h1.getCell(c).alignment = { horizontal: 'center' };
    h2.getCell(c).value = `ปี ${Y + 542}`; h2.getCell(c + 1).value = `ปี ${Y + 543}`;
  }
  const blocks = [
    ['ห้าง+Makro', [...SHOPS.slice(1), ...MALLS, ...(yoy.at.has(OTHER.key) ? [OTHER] : [])]],
    ['ร้านค้า+เบเกอรี่ห้าง', [SHOPS[0], ...MALL_BAKERY]],
  ];
  const vals = blocks.map(([label, rows], b) => {
    const r = ws.getRow(4 + b), out = [];
    styleRow(r, LAST);
    r.getCell(1).value = label;
    // ช่วงแถวที่ติดกัน → SUM(a:b)
    const runs = [];
    for (const x of rows.map((q) => yoy.at.get(q.key).row).sort((p, q) => p - q)) { const last = runs.at(-1); if (last && last[1] === x - 1) last[1] = x; else runs.push([x, x]); }
    for (let m = 0; m <= 12; m++) for (const o of [0, 1]) {
      const list = rows.map((x) => yoy.at.get(x.key).vals[m][o]);
      const v = list.every((x) => x == null) ? null : sum(list);
      out.push(v);
      if (v == null) continue;
      const C = colName(yoy.col(m, o));
      r.getCell(2 + m * 2 + o).value = fx(`SUM(${runs.map(([a, z]) => `'เทียบปี'!${C}${a}:${C}${z}`).join(',')})`, v);
    }
    return out;
  });
  styleRow(t, LAST, SUB);
  t.getCell(1).value = 'รวมทั้งหมด';
  for (let c = 0; c < 26; c++) if (vals[0][c] != null) { const C = colName(c + 2); t.getCell(c + 2).value = fx(`${C}4+${C}5`, vals[0][c] + vals[1][c]); }
  ws.getCell(8, 1).value = 'จัดแถวตามไฟล์เดิม: ห้าง+Makro รวม เบเกอรี่ / Online / เอเย่น / ไดเร็คเซลส์ ด้วย';
  ws.getCell(8, 1).font = NOTE;
  for (let c = 2; c <= LAST; c++) for (let r = 4; r <= 6; r++) ws.getCell(r, c).numFmt = N2;
  ws.views = [{ state: 'frozen', xSplit: 1, ySplit: 3 }];
}

// แผ่น Online: แยกตามช่องทาง (คำนำหน้ารหัสลูกค้า 01-OE / 01-OL / …) พร้อมยอดรวมย่อย
function onlineSheet(ws, d) {
  [12, 16, 46, 18].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ws.getColumn(4).numFmt = N2;
  ws.addRow([`Online เดือน ${d.title}`]).font = TITLE;
  styleRow(ws.addRow(['ลำดับ', 'รหัสลูกค้า', 'ชื่อลูกค้า', 'ยอดขายสุทธิ']), 4, HEAD);
  const by = new Map();
  for (const c of d.customers.filter((x) => x.group === 'Online')) { const p = c.code.slice(0, 5); (by.get(p) || by.set(p, []).get(p)).push(c); }
  const subs = [];
  let grand = 0;
  for (const p of [...by.keys()].sort()) {
    const first = ws.rowCount + 1, rows = by.get(p), s = sum(rows.map((c) => c.amount));
    rows.forEach((c, i) => styleRow(ws.addRow([i + 1, c.code, c.name, c.amount]), 4));
    grand += s;
    styleRow(ws.addRow(['รวม', null, null, fx(`SUM(D${first}:D${ws.rowCount})`, s)]), 4, SUB);
    subs.push(`D${ws.rowCount}`);
  }
  styleRow(ws.addRow(['รวมทั้งหมด', null, null, subs.length ? fx(subs.join('+'), grand) : 0]), 4, SUB);
  ws.views = [{ state: 'frozen', ySplit: 2 }];
}

function newBook() {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'TSS Supply Chain';
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;
  return wb;
}

function salesBook(d) {
  const wb = newBook();
  summarySheet(wb.addWorksheet('สรุปบาท'), `ยอดขายเดือน ${d.title}`, d.customers.map((c) => ({ type: c.type, group: c.group, v: c.amount })), 'ยอดขายสุทธิ',
    'บาท ก่อน VAT หักใบลดหนี้ · ที่มา Express (TSS) ไม่รวมฝากขายตามยอดสั่ง');
  const n = d.customers.filter((c) => !c.known).length;
  table(wb.addWorksheet('รายลูกค้า'), {
    title: `ยอดขายรายลูกค้า เดือน ${d.title}`,
    note: n ? `ลูกค้า ${n} รายยังไม่อยู่ในมาสเตอร์ไฟล์ (ดูคอลัมน์หมายเหตุ) ระบบจัดเป็นร้านค้าทั่วไปหรือออกบูธไว้ก่อน` : null,
    headers: ['ลำดับ', 'รหัสลูกค้า', 'ชื่อลูกค้า', 'ยอดขายสุทธิ', 'กลุ่มลูกค้า', 'ประเภท', 'หมายเหตุ'], widths: [8, 16, 50, 18, 30, 18, 24], formats: { 4: N2 },
    rows: () => d.customers.map((c, i) => [i + 1, c.code, c.name, c.amount, c.group, c.type, c.known ? null : 'ไม่อยู่ในมาสเตอร์ไฟล์']),
    totalRow: (s) => ['รวม', null, null, s('D', d.total)],
  });
  const yoy = yoySheet(wb.addWorksheet('เทียบปี'), d);
  khunWanSheet(wb.addWorksheet('คุณหวาน'), d, yoy);
  onlineSheet(wb.addWorksheet('Online'), d);
  return { wb, yoy };
}

function kiloBook(d) {
  const wb = newBook();
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const lines = d.kg.lines.slice().sort((a, b) => cmp(a.sku, b.sku) || cmp(a.cust, b.cust));
  const skuName = (sku) => d.skuName.get(sku) || '', custName = (c) => d.names.get(c) || '';
  summarySheet(wb.addWorksheet('สรุปกิโล'), `ยอดขายกิโลเดือน ${d.title}`, lines.map((l) => ({ type: l.type, group: l.group, v: l.kg })), 'กิโล',
    'กิโลกรัม หักใบลดหนี้/รับคืน · ที่มา Express (TSS) ไม่รวมฝากขายตามยอดสั่ง');
  const bySku = new Map();
  for (const l of lines) bySku.set(l.sku, (bySku.get(l.sku) || 0) + l.kg);
  table(wb.addWorksheet('สรุปตามสินค้า'), {
    title: `กิโลตามสินค้า เดือน ${d.title}`, headers: ['รหัสสินค้า', 'รายการสินค้า', 'กิโล'], widths: [16, 60, 18], formats: { 3: N2 },
    rows: () => [...bySku].map(([s, kg]) => [s, skuName(s), kg]), totalRow: (s) => ['รวม', null, s('C', d.totalKg)],
  });
  table(wb.addWorksheet('รายสินค้า×ลูกค้า'), {
    title: `กิโลรายสินค้า × ลูกค้า เดือน ${d.title}`,
    headers: ['รหัสสินค้า', 'รายการสินค้า', 'รหัสลูกค้า', 'ชื่อลูกค้า', 'ขาย', 'หน่วยนับ', 'ลดหนี้', 'ขายสุทธิ', 'ตัวแปลง', 'กิโล', 'กลุ่มลูกค้า', 'ประเภท'],
    widths: [14, 48, 14, 38, 12, 11, 12, 12, 10, 14, 28, 17], formats: { 5: N2, 7: N2, 8: N2, 9: FACTOR, 10: N2 },
    rows: (first) => lines.map((l, i) => {
      const r = first + i;
      return [l.sku, skuName(l.sku), l.cust, custName(l.cust), l.sold, l.unit, l.returned || null, fx(`E${r}-G${r}`, l.sold - l.returned), l.factor, fx(`H${r}*I${r}`, l.kg), l.group, l.type];
    }),
    totalRow: (s) => ['รวม', null, null, null, null, null, null, null, null, s('J', d.totalKg)],
  });
  table(wb.addWorksheet('ใบลดหนี้'), {
    title: `ใบลดหนี้/รับคืนสินค้า เดือน ${d.title}`,
    headers: ['เลขที่', 'วันที่', 'รหัสลูกค้า', 'ชื่อลูกค้า', 'อ้างถึงใบกำกับ', 'รหัสสินค้า', 'ชื่อสินค้า', 'จำนวน', 'หน่วยนับ', 'มูลค่าก่อน VAT'],
    widths: [13, 12, 14, 38, 14, 14, 48, 12, 10, 16], formats: { 8: N2, 10: N2 },
    rows: () => d.returns.map((r) => [r.doc_num, `${r.d.slice(8)}/${r.d.slice(5, 7)}/${Number(r.d.slice(0, 4)) + 543}`, r.cust_code, custName(r.cust_code), r.ref_doc, r.sku, r.name || skuName(r.sku), r.qty, r.unit_code, r.amount]),
    totalRow: (s) => ['รวม', null, null, null, null, null, null, null, null, s('J', sum(d.returns.map((r) => r.amount)))],
  });
  const unknown = d.kg.unknown.slice().sort((a, b) => (a.factor == null) - (b.factor == null) || b.sold - a.sold);
  table(wb.addWorksheet('ตรวจตัวแปลง'), {
    title: 'สินค้าที่ไม่มีตัวแปลงในไฟล์ฝ่ายขาย',
    note: 'มีตัวเลข = ระบบใช้น้ำหนักจาก WMS หรือชื่อสินค้าแทน กรุณาตรวจ · ว่าง = ไม่นับกิโล (วัสดุ ค่าบริการ ส่วนลด หรือยังไม่รู้น้ำหนัก)',
    headers: ['รหัสสินค้า', 'รายการสินค้า', 'หน่วยนับ', 'ขาย', 'ลดหนี้', 'ตัวแปลงที่ระบบใช้'], widths: [16, 60, 12, 14, 14, 20], formats: { 4: N2, 5: N2, 6: FACTOR },
    rows: () => unknown.map((u) => [u.sku, skuName(u.sku), u.unit, u.sold, u.returned || null, u.factor]),
  });
  return wb;
}

// สร้างไฟล์ทั้งสองลงดิสก์ → ตัวเลขสรุปสำหรับข้อความในไลน์
async function writeMonthlyBooks(db, ym, { shop, salesPath, kiloPath }) {
  const d = buildMonthlyData(db, ym, { shop });
  if (!d.customers.length) return { empty: true, ym };
  const { wb, yoy } = salesBook(d);
  await wb.xlsx.writeFile(salesPath);
  await kiloBook(d).xlsx.writeFile(kiloPath);
  // ข้อความสรุปใช้แถว "รวมทั้งหมด" แบบไฟล์เดิม (ไทย-เยอรมัน / Shop/ใบกำกับ แยกไว้ต่างหาก ปีก่อนยอดสูงจน % เพี้ยน)
  const g = yoy.at.get('all').vals;
  const pick = (v) => ({ ly: v[0], ty: v[1], ly_kg: v[4], ty_kg: v[5] });
  return { empty: false, ym, title: d.title, months: yoy.M, month: pick(g[yoy.M - 1]), ytd: pick(g[12]), total: d.total, total_kg: d.totalKg,
    unknown_customers: d.customers.filter((c) => !c.known).length, unknown_skus: d.kg.unknown.length };
}

module.exports = { buildMonthlyData, writeMonthlyBooks, liveMonths, monthTitle, lastDay, HISTORY_ROWS };
