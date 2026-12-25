'use strict';

// สินค้าราคาพิเศษ CONSI (90021/90022/90023) แตกเป็นรายการย่อย ตามใบกำกับที่เปิดจริง ตัดใบยกเลิก (2026-12-23) — อ่านอย่างเดียว
// รันบนเครื่องเซิร์ฟเวอร์ (เห็นไดรฟ์ Express) จากโฟลเดอร์ server:
//   node scripts/consi-special-price.js 2026-12-01 2026-12-23 consi-special.xlsx
// ราคา = ราคาโปรของบรรทัดรหัสรวมในใบกำกับ (TRNVAL ÷ จำนวน เช่น 90022-1 = 99)

const { parseSalesLineComponentRemark, readTable, EXPRESS_ROOT } = require('../jobs/importFromExpress');
const { isNonSalesDocNum } = require('../lib/salesDocs');

const COMPANY = 'CONSI';
const SPECIAL_SKU = /^9002[123](?:-|$)/;
const INVOICE_RECTYP = new Set(['0', '1', '3', '4']); // 5 = ลดหนี้ ไม่ใช่ใบกำกับขาย
const KIT_WITH_INNER = /^9502[89](?:-|$)/; // ชุดไส้กรอกบุฟเฟ่ต์ 95028 / 95029-x — หมายเหตุพิมพ์ไส้ในเป็น กก ต่อท้ายไว้ด้วย
const KG_NOTE = /\d\s*(?:กก|กค|kgs?)\s*$/i;

const t = (s) => String(s ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
const seqKey = (s) => t(s).replace(/^0+(?=\d)/, '');
const iso = (d) => (d instanceof Date && !isNaN(d) ? d.toISOString().slice(0, 10) : '');
const same = (a, b) => Math.abs(a - b) < 0.001;
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// หมายเหตุ 1 บรรทัด → รายการย่อย · "(สินค้า)ประกอบด้วย 10124-5 ..." = ไส้ในตัวแรกของชุด อยู่บรรทัดเดียวกับคำนำ
const CONSISTS = /^.{0,30}?ประกอบ(?:ไป)?ด้วย[\s:：;.,\-–=]*/;
// ไส้ในแบบมีเลขข้อ เช่น "2..10275-6 ปิคนิคเบค่อน 120 กรัม" (บรรทัดต่อจาก "ประกอบด้วย 1..รหัส")
const NUMBERED = /^\d{1,2}\s*[.)]+\s*(?=[A-Z]{0,3}\d{3,})/i;
function parseNote(raw) {
  const note = t(raw);
  const m = note.match(CONSISTS);
  if (!m && !NUMBERED.test(note)) return parseSalesLineComponentRemark(note);
  let rest = note.slice(m ? m[0].length : 0).replace(NUMBERED, '');
  if (rest.endsWith(')') && rest.split(')').length > rest.split('(').length) rest = rest.slice(0, -1).trim();
  if (!rest) return null; // มีแต่คำนำ ไม่มีสินค้า
  const c = parseSalesLineComponentRemark(rest);
  return { ...(c || { childCode: '', childName: rest, childQty: 0 }), note, consists: true };
}

// แตกหมายเหตุของบรรทัดรหัสรวม 1 บรรทัด → { items, problem }
function explodeLine(parentQty, notes) {
  const items = notes.map((note) => ({ ...parseNote(note), inner: false, kit: '' }));
  if (!items.length) return { items, problem: 'ไม่มีรายการย่อยในหมายเหตุ' };

  const balances = (list) => {
    if (same(list.reduce((s, x) => s + x.childQty, 0), parentQty)) return true;
    // ลืมพิมพ์ p เช่น "...340กรัม10": ใช้เลขท้ายเฉพาะเมื่อรวมแล้วเท่ากับจำนวนของรหัสรวมพอดี
    const guess = new Map();
    for (const x of list) {
      const m = x.childQty ? null : x.note.match(/(\d+)$/);
      if (m) guess.set(x, Number(m[1]));
    }
    if (!guess.size || !same(list.reduce((s, x) => s + (guess.get(x) ?? x.childQty), 0), parentQty)) return false;
    for (const [x, q] of guess) {
      x.childQty = q;
      x.childName = t(String(x.childName || '').replace(/\d+$/, '')) || null;
    }
    return true;
  };

  // รหัสชุดของแต่ละรายการ: ชุดที่อยู่ก่อนหน้า ถ้าไม่มีใช้ชุดแรกของบรรทัด
  const isKit = (x) => KIT_WITH_INNER.test(x.childCode);
  const done = (priced) => {
    let kit = items.find(isKit) || priced[0];
    let prev = null; // รายการคิดราคาตัวก่อนหน้า — "ประกอบด้วย" ขยายความตัวนี้
    for (const x of items) {
      if (priced.includes(x)) prev = x;
      if (isKit(x)) { kit = x; x.kit = x.childCode; continue; }
      x.inner = !priced.includes(x);
      const owner = (x.consists && prev) || kit;
      if (x.inner && owner) x.kit = owner.childCode;
    }
    return { items, problem: '' };
  };
  const core = items.filter((x) => !x.consists);
  if (core.length === items.length || items.every((x) => x.childQty > 0)) {
    if (balances(items)) return done(items);
  }
  if (core.length < items.length && core.length && balances(core)) return done(core);
  // มีสินค้าเดียวและไม่ได้พิมพ์จำนวน = ทั้งบรรทัดเป็นสินค้านั้น (เลขท้ายที่เหลืออาจเป็นปี/ขนาด จึงไม่ใช้)
  const single = core.length ? core : items;
  if (single.length === 1 && !single[0].childQty && parentQty) {
    single[0].childQty = parentQty;
    single[0].assumed = true;
    return done(single);
  }
  // ไส้ในของชุดบุฟเฟ่ต์ (กก): แสดงไว้แต่ไม่คิดราคา กันยอดซ้ำ
  const packs = core.filter((x) => !KG_NOTE.test(x.note));
  if (packs.length < core.length && packs.some(isKit) && balances(packs)) return done(packs);
  for (const x of items) if (isKit(x)) x.kit = x.childCode;
  const total = items.reduce((s, x) => s + x.childQty, 0);
  return { items, problem: `จำนวนย่อยรวม ${round2(total)} ไม่เท่ากับรหัสรวม ${parentQty}` };
}

function build({ headers, stcrd, remarks, customers = [], stmas = [], from, to }) {
  if (!headers.length) throw new Error('อ่านหัวใบ ARTRN ไม่ได้ หรือไม่มีข้อมูล');
  if (!('DOCSTAT' in headers[0])) {
    throw new Error(`ARTRN ไม่มีช่อง DOCSTAT จึงแยกใบยกเลิกไม่ได้ — ช่องที่มี: ${Object.keys(headers[0]).join(', ')}`);
  }
  const inRange = (d) => { const s = iso(d); return s >= from && s <= to; };
  const custName = new Map(customers.map((c) => [t(c.CUSCOD), t(c.CUSNAM)]));
  const known = new Set(stmas.map((p) => t(p.STKCOD).toUpperCase()));

  const head = new Map();
  const statusCount = {};
  const dropped = []; // ใบที่ตัดออก
  for (const h of headers) {
    const doc = t(h.DOCNUM);
    if (!doc) continue;
    head.set(doc, h);
    if (!inRange(h.DOCDAT) || !INVOICE_RECTYP.has(t(h.RECTYP)) || isNonSalesDocNum(doc)) continue;
    const st = t(h.DOCSTAT) || '(ว่าง)';
    statusCount[st] = (statusCount[st] || 0) + 1;
    if (st.toUpperCase() === 'C') dropped.push({ date: iso(h.DOCDAT), doc, cust: t(h.CUSCOD), custName: custName.get(t(h.CUSCOD)) || '', reason: 'ยกเลิก (DOCSTAT=C)' });
  }

  const lines = [];
  const noHead = new Set();
  for (const r of stcrd) {
    const doc = t(r.DOCNUM);
    const sku = t(r.STKCOD);
    if (!SPECIAL_SKU.test(sku) || !inRange(r.DOCDAT) || isNonSalesDocNum(doc)) continue;
    const h = head.get(doc);
    if (!h) {
      // STCRD มีเอกสารอื่นด้วย (โอน/รับ) จึงรายงานเฉพาะเล่มที่ไม่มีหัวใบ ไม่นำมารวม
      if (!noHead.has(doc)) dropped.push({ date: iso(r.DOCDAT), doc, cust: t(r.PEOPLE), custName: custName.get(t(r.PEOPLE)) || '', reason: 'ไม่มีหัวใบกำกับใน ARTRN' });
      noHead.add(doc);
      continue;
    }
    if (!INVOICE_RECTYP.has(t(h.RECTYP)) || t(h.DOCSTAT).toUpperCase() === 'C') continue;
    lines.push({ r, h, doc, sku, seq: seqKey(r.SEQNUM) });
  }

  // เก็บหมายเหตุเฉพาะเอกสารที่ใช้ (ใบกำกับเอง + SO อ้างอิง)
  for (const l of lines) {
    const ref = t(l.r.REFNUM || l.r.RDOCNUM);
    const m = ref.match(/^(\S+)\s+(\d+)$/);
    l.sources = [`${l.doc}|${l.seq}`];
    if (ref) l.sources.push(m ? `${m[1]}|${seqKey(m[2])}` : `${ref}|${l.seq}`);
    // ลำดับบรรทัดในใบกำกับไม่ตรงกับ SO เสมอไป — เดาจากลำดับเฉพาะเมื่อไม่มีเลขอ้างอิง ไม่งั้นได้รายการของบรรทัดอื่น
    else if (t(l.h.SONUM)) l.sources.push(`${t(l.h.SONUM)}|${l.seq}`);
  }
  const wanted = new Set(lines.flatMap((l) => l.sources));
  const notesByKey = new Map();
  const unusedByKey = new Map();
  for (const rm of remarks) {
    const key = `${t(rm.DOCNUM)}|${seqKey(rm.SEQNUM)}`;
    if (!wanted.has(key)) continue;
    const c = parseNote(rm.REMARK);
    if (!c || !(c.consists || c.childQty > 0 || known.has(c.childCode.toUpperCase()))) { // หมายเหตุทั่วไป — รวมไว้ในชีตแยกให้ตรวจได้ว่าไม่มีสินค้าตกหล่น
      if (t(rm.REMARK)) unusedByKey.set(key, [...(unusedByKey.get(key) || []), t(rm.REMARK)]);
      continue;
    }
    if (!notesByKey.has(key)) notesByKey.set(key, []);
    notesByKey.get(key).push(c.note);
  }

  const rows = [];
  const check = [];
  const unused = [];
  let parentAmount = 0;
  lines.sort((a, b) => iso(a.h.DOCDAT).localeCompare(iso(b.h.DOCDAT)) || a.doc.localeCompare(b.doc) || Number(a.seq) - Number(b.seq));
  for (const l of lines) {
    const qty = Math.abs(Number(l.r.XTRNQTY) || Number(l.r.TRNQTY) || 0);
    const amount = Number(l.r.TRNVAL) || 0;
    const price = qty ? round2(amount / qty) : null;
    parentAmount += amount;
    const base = { date: iso(l.h.DOCDAT), doc: l.doc, cust: t(l.h.CUSCOD), custName: custName.get(t(l.h.CUSCOD)) || '', parent: l.sku, parentName: t(l.r.STKDES), price };
    const key = l.sources.find((k) => notesByKey.has(k));
    const { items, problem } = explodeLine(qty, key ? notesByKey.get(key) : []);
    for (const k of l.sources) for (const note of unusedByKey.get(k) || []) unused.push({ ...base, source: k.split('|')[0], note });
    if (problem) check.push({ ...base, qty, amount, problem, notes: items.map((x) => x.note).join('\n') });
    for (const x of items) {
      rows.push({
        ...base, kit: x.kit, code: x.childCode, name: x.childName || '', qty: x.childQty || null,
        price: x.inner ? null : price,
        amount: x.inner || price == null || !x.childQty ? null : round2(x.childQty * price),
        remark: x.inner ? `ไส้ในของชุด ${x.kit} ไม่คิดราคา` : problem ? 'ต้องตรวจ' : x.assumed ? 'ไม่ได้ระบุจำนวน ใช้จำนวนรหัสรวม' : '',
      });
    }
  }
  return { rows, check, unused, dropped, statusCount, lineCount: lines.length, parentAmount };
}

async function writeXlsx(file, res) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const sheet = (name, columns, data) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = columns.map(([header, key, width, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
    ws.getRow(1).font = { bold: true };
    ws.addRows(data);
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  };
  const doc = [['วันที่', 'date', 12], ['เลขใบกำกับ', 'doc', 14], ['รหัสลูกค้า', 'cust', 14], ['ชื่อลูกค้า', 'custName', 34]];
  const parent = [['รหัสรวม', 'parent', 11], ['ชื่อรหัสรวม', 'parentName', 28]];
  sheet('รายการย่อย', [...doc, ...parent, ['รหัสชุด/บุฟเฟ่ต์', 'kit', 15], ['รหัสสินค้า', 'code', 13], ['ชื่อสินค้า', 'name', 42], ['จำนวน', 'qty', 10, '#,##0.##'],
    ['ราคาโปร', 'price', 10, '#,##0.00'], ['รวม', 'amount', 13, '#,##0.00'], ['หมายเหตุ', 'remark', 30]], res.rows);
  sheet('ต้องตรวจ', [...doc, ...parent, ['จำนวน', 'qty', 10, '#,##0.##'], ['ราคาโปร', 'price', 10, '#,##0.00'], ['ยอดในใบ', 'amount', 13, '#,##0.00'],
    ['ปัญหา', 'problem', 42], ['หมายเหตุใน Express', 'notes', 60]], res.check);
  sheet('ใบที่ตัดออก', [...doc, ['เหตุผล', 'reason', 28]], res.dropped);
  sheet('หมายเหตุที่ไม่ได้ใช้', [...doc, ...parent, ['เอกสารที่มีหมายเหตุ', 'source', 20], ['ข้อความใน Express', 'note', 70]], res.unused);
  await wb.xlsx.writeFile(file);
}

function summary(res) {
  const fmt = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return [
    `ใบกำกับในช่วง แยกตาม DOCSTAT: ${JSON.stringify(res.statusCount)}`,
    `ใบที่ตัดออก: ${res.dropped.length}`,
    `บรรทัดรหัสรวม: ${res.lineCount} · รายการย่อย: ${res.rows.length} · ต้องตรวจ: ${res.check.length} · หมายเหตุที่ไม่ได้ใช้: ${res.unused.length}`,
    `ยอดรหัสรวมในใบ ${fmt(res.parentAmount)} · ยอดรายการย่อย ${fmt(res.rows.reduce((s, r) => s + (r.amount || 0), 0))}`,
  ].join('\n');
}

async function main() {
  const [from, to, out = 'consi-special.xlsx'] = process.argv.slice(2);
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(from || '') || !day.test(to || '') || from > to || !/\.xlsx$/i.test(out)) {
    throw new Error('ใช้: node scripts/consi-special-price.js YYYY-MM-DD YYYY-MM-DD [ไฟล์ผล.xlsx]');
  }
  console.log(`Express: ${EXPRESS_ROOT}\\${COMPANY} · ${from} ถึง ${to}`);
  const names = ['ARTRN.DBF', 'STCRD.DBF', 'ARTRNRM.DBF', 'ARMAS.DBF', 'STMAS.DBF'];
  const [headers, stcrd, remarks, customers, stmas] = await Promise.all(names.map((n) => readTable(COMPANY, n)));
  [headers, stcrd, remarks].forEach((rows, i) => { if (!rows.length) throw new Error(`อ่าน ${names[i]} ไม่ได้ หรือไม่มีข้อมูล (เครื่องนี้เห็นไดรฟ์ Express หรือไม่)`); });
  const res = build({ headers, stcrd, remarks, customers, stmas, from, to });
  await writeXlsx(out, res);
  console.log(`${summary(res)}\nเขียนผลแล้ว: ${require('path').resolve(out)}`);
}

if (require.main === module) main().catch((e) => { console.error('ผิดพลาด:', e.message); process.exit(1); });

module.exports = { explodeLine, build, writeXlsx, summary };
