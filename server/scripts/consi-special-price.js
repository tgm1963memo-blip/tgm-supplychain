'use strict';

// สินค้าราคาพิเศษ CONSI (90021/90022/90023) แตกเป็นรายการย่อย ตามใบกำกับที่เปิดจริง ตัดใบยกเลิก (2026-12-23) — อ่านอย่างเดียว
// รันบนเครื่องเซิร์ฟเวอร์ (เห็นไดรฟ์ Express) จากโฟลเดอร์ server:
//   node scripts/consi-special-price.js 2026-12-01 2026-12-23 consi-special.xlsx
// ชีต Pivot: รหัสชุด (เช่น 20421-A, 95028) แตกเป็นสินค้าย่อยตามสูตรใน Express (STBOM) 1 แถว = 1 สินค้าย่อย (2026-12-25)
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

// ชื่อยาวจนจำนวนตกไปบรรทัดถัดไป ("80021-550 ... 550g" แล้วบรรทัดใหม่ "10p") → ต่อกลับเข้าสินค้าบรรทัดก่อนหน้า
const QTY_ONLY = /^\d+(?:\.\d+)?\s*p\.?$/i;
function joinWrappedQty(notes) {
  const out = [];
  for (const note of notes) {
    const prev = out[out.length - 1];
    if (QTY_ONLY.test(note) && prev && /^[A-Z]{0,3}\d{3,}/i.test(prev) && !parseNote(prev)?.childQty) out[out.length - 1] = `${prev} ${note}`;
    else out.push(note);
  }
  return out;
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

// ---- สูตรสินค้าชุด (STBOM) ----
const codeKey = (s) => t(s).toUpperCase();
const SET_CODE = /-\d*[A-Z]+\d*$/; // รหัสลงท้าย -A / -B / -B15 / -1A
const BATCH = /1\s*ชุด\s*\/\s*(\d+)\s*ถ้วย/; // 95028 "(1ชุด/10ถ้วย)" — สูตรต่อ 10 ถ้วย แต่ขายเป็นถ้วย
// วาฟเฟิล: สูตรใน Express เป็นต่อ 12 ชุด (ผู้ใช้ยืนยัน 2026-12-25) — หารเฉพาะเมื่อสูตรยังเป็นจำนวนเต็มถุง/แพค ถ้าแก้ใน Express เป็นต่อชุดแล้วจะไม่หารซ้ำ
const BATCH_BY_CODE = new Map([['30020-A', 12], ['30020-B', 12]]);

// sources เรียงตามลำดับที่ใช้ก่อน: [{ company, stbom, stmas }] · units = ISTAB
function recipeBook(sources, units = []) {
  const unitName = new Map(units.filter((u) => t(u.TABTYP) === '20').map((u) => [t(u.TYPCOD), t(u.TYPDES)]));
  const books = sources.map(({ company, stbom, stmas }) => {
    const sets = new Map();
    for (const b of stbom) {
      if (!t(b.STKCOD)) continue;
      const k = codeKey(b.PSTKCOD);
      if (!sets.has(k)) sets.set(k, []);
      sets.get(k).push(b);
    }
    return { company, sets, items: new Map(stmas.map((p) => [codeKey(p.STKCOD), p])) };
  });
  const cancelled = (p) => /ยกเลิก/.test(t(p?.STKDES));
  const item = (code) => {
    const hits = books.map((b) => b.items.get(codeKey(code))).filter(Boolean);
    const p = hits.find((x) => !cancelled(x)) || hits[0];
    return { name: t(p?.STKDES), unit: unitName.get(t(p?.QUCOD)) || t(p?.QUCOD) };
  };
  const recipe = (code) => {
    const k = codeKey(code);
    const hits = books.filter((b) => b.sets.has(k));
    const b = hits.find((x) => !cancelled(x.items.get(k))) || hits[0];
    if (!b) return null;
    const wholePacks = b.sets.get(k).every((x) => Number(x.BOMQTY) >= 1);
    const batch = Number(t(b.items.get(k)?.STKDES).match(BATCH)?.[1]) || (wholePacks && BATCH_BY_CODE.get(k)) || 1;
    const parts = [...b.sets.get(k)].sort((x, y) => Number(x.SEQNUM) - Number(y.SEQNUM)).map((x) => ({
      code: t(x.STKCOD), ...item(x.STKCOD), qty: (Number(x.BOMQTY) || 0) / batch, cost: (Number(x.STNPR) || 0) / batch, // STNPR = ต้นทุนรวมของบรรทัดสูตร ไม่ใช่ต่อหน่วย
    }));
    return { company: b.company, batch, parts, cost: parts.reduce((s, p) => s + p.cost, 0) };
  };
  return { item, recipe };
}

// แบ่งยอดตามน้ำหนัก เศษสตางค์ลงแถวสุดท้าย ผลรวมเท่ายอดเดิมเสมอ
function split(amount, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  let left = round2(amount);
  return weights.map((w, i) => {
    const v = i === weights.length - 1 ? left : round2(total ? (amount * w) / total : amount / weights.length);
    left = round2(left - v);
    return v;
  });
}

// 1 แถว = 1 สินค้าย่อย · จำนวนชุดอยู่แถวแรกของชุดเท่านั้น และยอดขายแบ่งตามต้นทุนในสูตร จึงรวมใน pivot ได้โดยไม่ซ้ำ
function pivotRows(lines, book) {
  const rows = [];
  const used = new Map(); // รหัสชุดที่ขาย → สูตรที่ใช้
  for (const l of lines) {
    const base = {
      month: l.date.slice(0, 7), date: new Date(`${l.date}T00:00:00Z`), doc: l.doc, cust: l.cust, custName: l.custName,
      parent: l.parent, parentName: book.item(l.parent).name || l.parentName, price: l.price,
    };
    const unit = book.item(l.parent).unit || 'แพค';
    const sold = l.items.filter((x) => !x.inner);
    // จำนวนย่อยเชื่อไม่ได้ → แถวเดียวตามใบกำกับ รายละเอียดอยู่ชีตต้องตรวจ
    if (l.problem || !sold.length) {
      rows.push({ ...base, type: 'ต้องตรวจ', code: l.parent, name: base.parentName, qty: l.qty, subCode: l.parent, subName: base.parentName, per: 1, unit, subQty: l.qty, amount: round2(l.amount), remark: l.problem });
      continue;
    }
    const amounts = split(l.amount, sold.map((x) => x.childQty));
    sold.forEach((x, i) => {
      const r = book.recipe(x.childCode);
      const name = book.item(x.childCode).name || x.childName || '';
      const isSet = r || SET_CODE.test(codeKey(x.childCode)) || l.items.some((y) => y.inner && y.kit === x.childCode);
      const own = { ...base, type: isSet ? 'สินค้าชุด' : 'สินค้าเดี่ยว', code: x.childCode, name };
      const notes = x.assumed ? ['ไม่ได้ระบุจำนวน ใช้จำนวนรหัสรวม'] : [];
      if (isSet) {
        const k = codeKey(x.childCode);
        const u = used.get(k) || { code: x.childCode, name, recipe: r, qty: 0, minPrice: Infinity };
        u.qty += x.childQty;
        if (l.price > 0) u.minPrice = Math.min(u.minPrice, l.price);
        used.set(k, u);
      }
      if (!r) {
        if (isSet) notes.push('ไม่มีสูตรชุดใน Express');
        rows.push({ ...own, qty: x.childQty, subCode: x.childCode, subName: name, per: 1, unit, subQty: x.childQty, amount: amounts[i], remark: notes.join(' · ') });
        return;
      }
      if (l.price > 0 && r.cost > l.price) notes.push('ต้นทุนสูตรสูงกว่าราคาขาย ตรวจจำนวนต่อชุด');
      const shares = split(amounts[i], r.parts.map((p) => p.cost));
      r.parts.forEach((p, j) => rows.push({
        ...own, qty: j ? 0 : x.childQty, subCode: p.code, subName: p.name, per: p.qty, unit: p.unit,
        subQty: Math.round(p.qty * x.childQty * 1e4) / 1e4, amount: shares[j], remark: notes.join(' · '),
      }));
    });
  }
  const recipes = [...used.values()].sort((a, b) => a.code.localeCompare(b.code)).flatMap(({ code, name, recipe: r, qty, minPrice }) => (r
    ? r.parts.map((p) => ({
      code, name, sold: qty, subCode: p.code, subName: p.name, per: p.qty, unit: p.unit, cost: round2(p.cost), source: r.company,
      remark: [r.batch > 1 ? `สูตรใน Express ต่อ ${r.batch} ชุดที่ขาย หารแล้ว` : '', r.cost > minPrice ? `ต้นทุนสูตร ${round2(r.cost)} สูงกว่าราคาขาย ${minPrice}` : ''].filter(Boolean).join(' · '),
    }))
    : [{ code, name, sold: qty, remark: 'ไม่มีสูตรชุดใน Express' }]));
  return { rows, recipes };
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
  const rawByKey = new Map();
  for (const rm of remarks) {
    const key = `${t(rm.DOCNUM)}|${seqKey(rm.SEQNUM)}`;
    if (!wanted.has(key) || !t(rm.REMARK)) continue;
    if (!rawByKey.has(key)) rawByKey.set(key, []);
    rawByKey.get(key).push(t(rm.REMARK));
  }
  for (const [key, raw] of rawByKey) {
    for (const note of joinWrappedQty(raw)) {
      const c = parseNote(note);
      const use = c && (c.consists || c.childQty > 0 || known.has(c.childCode.toUpperCase()));
      const map = use ? notesByKey : unusedByKey; // หมายเหตุทั่วไป — รวมไว้ในชีตแยกให้ตรวจได้ว่าไม่มีสินค้าตกหล่น
      map.set(key, [...(map.get(key) || []), use ? c.note : note]);
    }
  }

  const rows = [];
  const detail = []; // ต่อบรรทัดรหัสรวม — ใช้ทำชีต Pivot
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
    detail.push({ ...base, qty, amount, items, problem });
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
  return { rows, lines: detail, check, unused, dropped, statusCount, lineCount: lines.length, parentAmount };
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
  if (res.pivot) {
    const cols = [['เดือน', 'month', 10], ['วันที่', 'date', 12, 'yyyy-mm-dd'], ...doc.slice(1), ...parent, ['ประเภท', 'type', 12], ['รหัสสินค้า', 'code', 13], ['ชื่อสินค้า', 'name', 42],
      ['จำนวนขาย', 'qty', 11, '#,##0.##'], ['รหัสสินค้าย่อย', 'subCode', 15], ['ชื่อสินค้าย่อย', 'subName', 42], ['จำนวนต่อชุด', 'per', 12, '#,##0.####'], ['หน่วยย่อย', 'unit', 11],
      ['จำนวนย่อยรวม', 'subQty', 14, '#,##0.##'], ['ราคาโปร', 'price', 10, '#,##0.00'], ['ยอดขาย', 'amount', 13, '#,##0.00'], ['หมายเหตุ', 'remark', 40]];
    const ws = wb.addWorksheet('Pivot', { views: [{ state: 'frozen', ySplit: 1 }] });
    cols.forEach(([, , width, numFmt], i) => { const c = ws.getColumn(i + 1); c.width = width; if (numFmt) c.numFmt = numFmt; });
    if (res.pivot.rows.length) {
      ws.addTable({
        name: 'ConsiPivot', ref: 'A1', headerRow: true, style: { theme: 'TableStyleLight9', showRowStripes: true },
        columns: cols.map(([name]) => ({ name, filterButton: true })), rows: res.pivot.rows.map((r) => cols.map(([, key]) => r[key] ?? '')),
      });
    }
    sheet('สูตรชุด', [['รหัสชุด', 'code', 13], ['ชื่อชุด', 'name', 42], ['จำนวนชุดที่ขาย', 'sold', 15, '#,##0.##'], ['รหัสสินค้าย่อย', 'subCode', 15], ['ชื่อสินค้าย่อย', 'subName', 42],
      ['จำนวนต่อชุด', 'per', 12, '#,##0.####'], ['หน่วยย่อย', 'unit', 11], ['ต้นทุนในสูตร', 'cost', 13, '#,##0.00'], ['แฟ้มที่ใช้สูตร', 'source', 14], ['หมายเหตุ', 'remark', 46]], res.pivot.recipes);
  }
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
  const p = res.pivot;
  return [
    `ใบกำกับในช่วง แยกตาม DOCSTAT: ${JSON.stringify(res.statusCount)}`,
    `ใบที่ตัดออก: ${res.dropped.length}`,
    `บรรทัดรหัสรวม: ${res.lineCount} · รายการย่อย: ${res.rows.length} · ต้องตรวจ: ${res.check.length} · หมายเหตุที่ไม่ได้ใช้: ${res.unused.length}`,
    `ยอดรหัสรวมในใบ ${fmt(res.parentAmount)} · ยอดรายการย่อย ${fmt(res.rows.reduce((s, r) => s + (r.amount || 0), 0))}`,
    ...(p ? [`ชีต Pivot: ${p.rows.length} แถว · ยอดขาย ${fmt(p.rows.reduce((s, r) => s + r.amount, 0))} · รหัสชุด ${new Set(p.recipes.map((r) => r.code)).size} · ไม่มีสูตร: ${p.recipes.filter((r) => !r.subCode).map((r) => r.code).join(', ') || '-'}`] : []),
  ].join('\n');
}

async function main() {
  const [from, to, out = 'consi-special.xlsx'] = process.argv.slice(2);
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(from || '') || !day.test(to || '') || from > to || !/\.xlsx$/i.test(out)) {
    throw new Error('ใช้: node scripts/consi-special-price.js YYYY-MM-DD YYYY-MM-DD [ไฟล์ผล.xlsx]');
  }
  console.log(`Express: ${EXPRESS_ROOT}\\${COMPANY} · ${from} ถึง ${to}`);
  const names = ['ARTRN.DBF', 'STCRD.DBF', 'ARTRNRM.DBF', 'STBOM.DBF', 'ARMAS.DBF', 'STMAS.DBF', 'ISTAB.DBF'];
  const [[headers, stcrd, remarks, stbom, customers, stmas, istab], tssBom, tssMas] = await Promise.all([
    Promise.all(names.map((n) => readTable(COMPANY, n))), readTable('TSS', 'STBOM.DBF'), readTable('TSS', 'STMAS.DBF')]);
  [headers, stcrd, remarks, stbom].forEach((rows, i) => { if (!rows.length) throw new Error(`อ่าน ${names[i]} ไม่ได้ หรือไม่มีข้อมูล (เครื่องนี้เห็นไดรฟ์ Express หรือไม่)`); });
  const res = build({ headers, stcrd, remarks, customers, stmas, from, to });
  // สูตรของ CONSI ก่อน ถ้าไม่มีหรือเลิกใช้แล้วจึงใช้ของ TSS
  res.pivot = pivotRows(res.lines, recipeBook([{ company: COMPANY, stbom, stmas }, { company: 'TSS', stbom: tssBom, stmas: tssMas }], istab));
  await writeXlsx(out, res);
  console.log(`${summary(res)}\nเขียนผลแล้ว: ${require('path').resolve(out)}`);
}

if (require.main === module) main().catch((e) => { console.error('ผิดพลาด:', e.message); process.exit(1); });

module.exports = { explodeLine, build, recipeBook, pivotRows, writeXlsx, summary };
