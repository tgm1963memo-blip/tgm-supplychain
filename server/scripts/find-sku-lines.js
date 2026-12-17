'use strict';

// หาบรรทัดรหัสสินค้า (ค่าเริ่ม ST001/ST002) ใน Express STCRD.DBF โดยตรง แล้วจับคู่กับหัวใบ ARTRN (2026-12-17) — อ่านอย่างเดียว
// ใช้หาว่ารายได้ ST อยู่ในบิลเล่มไหน ทำไมไม่อยู่ใน invoice_lines / sales_lines_daily · รันบนเครื่องเซิร์ฟเวอร์ (เห็นไดรฟ์ Express):
//   node scripts/find-sku-lines.js 2026-11 find-sku-2026-11.txt
//   (ชื่อไฟล์ .txt ท้ายสุด = เขียนผลลงไฟล์ UTF-8 เอง — scripts/_outFile.js · อย่าใช้ | Out-File ของ PowerShell ไทยเพี้ยน)
// อาร์กิวเมนต์: YYYY-MM [รหัสสินค้าคั่นด้วย , ] [บริษัทคั่นด้วย , ] [ไฟล์ผล.txt]

const { readTable, EXPRESS_ROOT } = require('../jobs/importFromExpress');
const { isNonSalesDocNum } = require('../lib/salesDocs');

const args = require('./_outFile').useOutFile(process.argv.slice(2));
const ym = args[0];
const skus = new Set((args[1] || 'ST001,ST002').split(',').map((s) => s.trim().toUpperCase()));
const companies = (args[2] || 'TSS,TSS-NV,CONSI').split(',').map((s) => s.trim());
if (!/^\d{4}-\d{2}$/.test(ym || '')) { console.error('ใช้: node scripts/find-sku-lines.js YYYY-MM [ST001,ST002] [TSS,TSS-NV,CONSI]'); process.exit(1); }

const iso = (d) => {
  if (d instanceof Date) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const s = String(d || '').trim();
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s.slice(0, 10);
};
const t = (s) => String(s ?? '').trim();
const fmt = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

(async () => {
  console.log(`Express: ${EXPRESS_ROOT}\nเดือน: ${ym} · รหัสสินค้า: ${[...skus].join(', ')} · บริษัท: ${companies.join(', ')}\n`);
  // ค้นกว้าง: ทุกคอลัมน์ข้อความที่มี ST001 / ST-001 / ST 001 (เผื่อรหัสไม่ได้อยู่ใน STKCOD หรือเขียนต่างกัน)
  const pat = new RegExp([...skus].map((k) => k.replace(/^([A-Z]+)0*(\d+)$/, (_, a, n) => `\\b${a}[-\\s]?0*${n}\\b`)).join('|'), 'i');
  const wide = (rows, table, co, dateField) => {
    const hit = new Map();
    for (const r of rows) for (const [k, v] of Object.entries(r)) {
      if (typeof v !== 'string' || !pat.test(v)) continue;
      const key = `${k} = ${t(v).slice(0, 40)}`;
      const a = hit.get(key) || { n: 0, inMonth: 0, sample: r };
      a.n++; if (!dateField || iso(r[dateField]).startsWith(ym)) a.inMonth++;
      hit.set(key, a);
    }
    if (!hit.size) { console.log(`  [ค้นกว้าง] ${co}/${table}: ไม่พบ`); return; }
    for (const [k, a] of [...hit].sort((x, y) => y[1].inMonth - x[1].inMonth).slice(0, 15)) {
      const sm = a.sample;
      console.log(`  [ค้นกว้าง] ${co}/${table}: ${k}  ทั้งหมด ${a.n} แถว · ในเดือน ${a.inMonth}  ตัวอย่าง: ${['DOCNUM', 'DOCDAT', 'STKCOD', 'STKDES', 'CUSCOD', 'PEOPLE', 'TRNVAL', 'NETVAL', 'RECTYP'].filter((c) => sm[c] !== undefined).map((c) => `${c}=${c === 'DOCDAT' ? iso(sm[c]) : t(sm[c])}`).join(' ')}`);
    }
  };
  for (const co of companies) {
    const all = await readTable(co, 'STCRD.DBF');
    const st = all.filter((r) => skus.has(t(r.STKCOD).toUpperCase()) && iso(r.DOCDAT).startsWith(ym));
    console.log(`=== ${co}: STCRD ทั้งไฟล์ ${all.length} บรรทัด · ในเดือน ${all.filter((r) => iso(r.DOCDAT).startsWith(ym)).length} · รหัสตรง ${st.length} บรรทัด ===`);
    wide(all, 'STCRD', co, 'DOCDAT');
    const ar = await readTable(co, 'ARTRN.DBF');
    wide(ar, 'ARTRN', co, 'DOCDAT');
    wide(await readTable(co, 'STMAS.DBF'), 'STMAS', co, null);
    if (!st.length) continue;
    const docs = new Set(st.map((r) => t(r.DOCNUM)));
    const heads = new Map();
    for (const h of ar) if (docs.has(t(h.DOCNUM))) heads.set(t(h.DOCNUM), h);
    const g = new Map();
    for (const r of st) {
      const doc = t(r.DOCNUM), h = heads.get(doc);
      const k = [doc.slice(0, 2), t(r.STKCOD).toUpperCase(), t(r.POSOPR), h ? t(h.RECTYP) : '-', isNonSalesDocNum(doc) ? 'ไม่นับเล่ม' : ''].join(' | ');
      const a = g.get(k) || { n: 0, trnval: 0, netval: 0, docs: new Set(), name: t(r.STKDES), custs: new Set() };
      a.n++; a.trnval += Number(r.TRNVAL) || 0; a.netval += Number(r.NETVAL) || 0; a.docs.add(doc); a.custs.add(t(r.PEOPLE));
      g.set(k, a);
    }
    console.log('เล่ม | รหัส | POSOPR | RECTYP หัวใบ ARTRN | หมายเหตุ  →  บรรทัด / ใบ / TRNVAL / NETVAL / ตัวอย่างใบ / ลูกค้า');
    for (const [k, a] of [...g].sort((x, y) => Math.abs(y[1].trnval) - Math.abs(x[1].trnval))) {
      console.log(`  ${k}  →  ${a.n} / ${a.docs.size} / ${fmt(a.trnval)} / ${fmt(a.netval)} / ${[...a.docs].slice(0, 3).join(',')} / ${[...a.custs].slice(0, 5).join(',')}  (${a.name})`);
    }
    // หัวใบ ARTRN ของใบที่มี ST: ยอดทั้งใบ เทียบยอดบรรทัด ST
    let net = 0, stv = 0;
    for (const [doc, h] of heads) { net += (t(h.RECTYP) === '5' ? -1 : 1) * (Number(h.NETVAL) || 0); stv += st.filter((r) => t(r.DOCNUM) === doc).reduce((s, r) => s + (Number(r.TRNVAL) || 0), 0); }
    console.log(`  ใบที่พบหัวใน ARTRN ${heads.size}/${docs.size} · NETVAL รวมทั้งใบ ${fmt(net)} · ยอดบรรทัด ST ในใบเหล่านั้น ${fmt(stv)}\n`);
  }
})().catch((e) => { console.error(e); process.exit(1); });
