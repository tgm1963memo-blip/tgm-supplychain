const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { buildApp } = require('../app');
const { createSession } = require('../middleware/auth');
const { runMigrations } = require('../db/migrations');

// พัฒนาสินค้าใหม่ (NPD) 2026-11-25 — flow 13 ขั้นคุมที่ server (routes/npdProjects.js)
const USERS = [['S', 'sales_officer'], ['S2', 'sales_officer'], ['H', 'sales_manager'], ['LIN', 'planning_officer'], ['O', 'manager'],
  ['RD', 'planning_officer'], ['CA', 'planning_officer'], ['FA', 'planning_officer'], ['AD', 'admin']];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function setup(t) {
  delete process.env.SMTP_USER; delete process.env.SMTP_PASSWORD; delete process.env.SMTP_PASS;
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  const tokens = {};
  for (const [uid, role] of USERS) {
    db.prepare('INSERT INTO sc_users(uid,name,role,pwd_hash) VALUES(?,?,?,?)').run(uid, 'User ' + uid, role, 'x');
    tokens[uid] = createSession(db, uid).token;
  }
  db.prepare("INSERT INTO customers(code,name,slm_id,is_active) VALUES('C1','ลูกค้า 1','101',1)").run();
  const server = buildApp(db).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => { await new Promise((r) => server.close(r)); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/npd_projects`;
  const call = async (route, method = 'GET', body, uid = 'S') => {
    const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${tokens[uid]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  const act = (id, action, body = {}, uid) => call(`/${id}/act/${action}`, 'POST', body, uid);
  const attach = async (id, kind, uid) => {
    const fd = new FormData();
    fd.append('kind', kind);
    fd.append('file', new Blob([PNG], { type: 'image/png' }), 'scan.png');
    const r = await fetch(`${base}/${id}/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${tokens[uid]}` }, body: fd });
    return { status: r.status, data: await r.json() };
  };
  assert.equal((await call('/settings', 'PUT', { lin: ['LIN'], o: ['O'], rd: ['RD'], cost_acct: ['CA'], factory_acct: ['FA'] }, 'AD')).status, 200);
  return { db, call, act, attach };
}

const item = (over = {}) => ({ name: 'ไส้กรอกใหม่', qty: '2', unit: 'กก.', targetPrice: '180', forecastKg: '500', brand: 'TGM', pack1G: '500', pack1Qty: '1',
  pack1Type: 'nylon', outer: 'box', outerQty: '10', boxType: 'logo', casing: 'hog', sliceMm: '0', pcsPerKg: '20', diameterMm: '22', weightG: '50',
  lengthVal: '12', lengthUnit: 'cm', storage: 'chill', storageDays: '30', coaPhys: 'lot', coaChem: 'lot', coaMicro: 'lot', coaYear: 'none',
  draftSpec: 'yes', detail: 'รสพริก', ...over });
const req = (over = {}) => ({ cust_code: 'C1', header: { contact: 'คุณเอ', phone: '0800000000', purpose: 'ทดสอบสูตร', deliveryDate: '2026-12-10', custGroup: 'ร้านอาหาร' }, items: [item()], ...over });

// flow v3 (ยืนยัน 2026-11-30): ① → ② หัวหน้า → ③ คุณโอ → ④ คุณอ้อย (พี่หลิน) → ⑥ RD
async function toRd(ctx) {
  const { call, act, attach } = ctx;
  const p = (await call('', 'POST', req())).data;
  assert.equal((await act(p.id, 'submit', { head_uid: 'H' })).data.status, 'pending_head');
  assert.equal((await act(p.id, 'head_approve', {}, 'H')).data.status, 'pending_o');
  assert.equal((await act(p.id, 'o_approve', {}, 'O')).data.status, 'pending_paper');
  assert.equal((await attach(p.id, 'scan_paper', 'LIN')).status, 200);
  assert.equal((await act(p.id, 'paper_pass', {}, 'LIN')).data.status, 'rd_queue');
  return p;
}
// ⑥ → ⑩ ตรวจภายในผ่านทั้งคู่ → พร้อมส่งลูกค้า
async function toCustomer(ctx, id) {
  const { act, attach } = ctx;
  assert.equal((await act(id, 'rd_accept', {}, 'RD')).data.status, 'rd_dev');
  await attach(id, 'draft_spec', 'RD');
  assert.equal((await act(id, 'rd_draft_spec', {}, 'RD')).data.status, 'costing');
  assert.equal((await act(id, 'acct_cost', { amount: 110 }, 'CA')).data.status, 'sample_ready');
  assert.equal((await act(id, 'rd_send', {}, 'RD')).data.status, 'review');
  assert.equal((await act(id, 'o_check', { decision: 'ok' }, 'O')).data.status, 'review', 'รอ Sales อีกคน');
  assert.equal((await act(id, 'sales_check', { decision: 'ok' })).data.status, 'ready_customer');
  assert.equal((await act(id, 'to_customer', { date: '2026-12-12' })).data.status, 'at_customer');
}

test('v3 happy path: approvals → RD → costing → internal review → customer → production spec → price → launched', async (t) => {
  const ctx = await setup(t);
  const { call, act, attach } = ctx;
  const p = await toRd(ctx);
  assert.match((await call(`/${p.id}`)).data.doc_no, /^NP\d{4}-\d{2}-001$/);
  assert.equal((await act(p.id, 'rd_accept', {}, 'O')).status, 403, 'คุณโอรับเรื่องแทน RD ไม่ได้');
  assert.equal((await act(p.id, 'rd_accept', {}, 'RD')).data.status, 'rd_dev');
  assert.equal((await act(p.id, 'rd_draft_spec', {}, 'RD')).status, 400, 'ต้องแนบ Draft Spec');
  await attach(p.id, 'draft_spec', 'RD');
  assert.equal((await act(p.id, 'rd_draft_spec', {}, 'RD')).data.status, 'costing');
  assert.equal((await act(p.id, 'acct_cost', {}, 'CA')).status, 400, 'ต้องกรอกทุน');
  const c = (await act(p.id, 'acct_cost', { amount: 110 }, 'CA')).data;
  assert.equal(c.status, 'sample_ready');
  assert.equal(c.cost.prelim.amount, 110);
  assert.equal((await act(p.id, 'rd_send', {}, 'RD')).data.status, 'review');
  const rv = (await call('', 'GET', null, 'O')).data.find(r => r.id === p.id);
  assert.equal(rv.awaiting_me, true, 'คุณโอต้องตรวจราคา');
  assert.equal((await call('', 'GET', null, 'S')).data[0].awaiting_me, true, 'Sales ต้องตรวจตัวอย่าง');
  assert.equal((await act(p.id, 'sales_check', { decision: 'ok' })).data.status, 'review');
  assert.equal((await act(p.id, 'sales_check', { decision: 'ok' })).status, 400, 'ตรวจซ้ำไม่ได้');
  assert.equal((await act(p.id, 'o_check', { decision: 'ok' }, 'O')).data.status, 'ready_customer');
  assert.equal((await act(p.id, 'to_customer', {})).data.status, 'at_customer');
  assert.equal((await act(p.id, 'feedback', { decision: 'pass' })).data.status, 'volume');
  assert.equal((await act(p.id, 'first_lot', { kg: 30, forecast: [{ month: '2027-01', kg: 300 }] })).status, 400, 'lot แรกต่ำกว่า 40 กก.');
  assert.equal((await act(p.id, 'first_lot', { kg: 100, forecast: [{ month: '2027-01', kg: 300 }] })).data.status, 'prod_spec');
  assert.equal((await act(p.id, 'rd_prod_spec', {}, 'RD')).status, 400, 'ต้องแนบ Spec ผลิต');
  await attach(p.id, 'prod_spec', 'RD');
  assert.equal((await act(p.id, 'rd_prod_spec', {}, 'RD')).data.status, 'spec_confirm');
  assert.equal((await act(p.id, 'customer_spec', { decision: 'pass' })).data.status, 'final_cost');
  assert.equal((await act(p.id, 'acct_final', { amount: 118.5 }, 'CA')).data.status, 'price_quote');
  assert.equal((await call(`/${p.id}`)).data.cost, undefined, 'Sales ไม่เห็นทุน');
  assert.equal((await call(`/${p.id}`, 'GET', null, 'LIN')).data.cost.final.amount, 118.5, 'พี่หลินเห็นทุน');
  assert.equal((await act(p.id, 'price_propose', { price: 175 })).data.status, 'price_review');
  assert.equal((await act(p.id, 'price_decide', { decision: 'approve' }, 'O')).data.status, 'sku_setup');
  assert.equal((await act(p.id, 'sku_open', {}, 'FA')).status, 400);
  const done = (await act(p.id, 'sku_open', { sku_code: 'NEW001', sku_name: 'ไส้กรอกใหม่' }, 'FA')).data;
  assert.equal(done.status, 'launched');
  assert.equal((await act(p.id, 'cancel', { reason: 'x' })).status, 400, 'ปิดแล้วยกเลิกไม่ได้');
});

test('approval order head → คุณโอ → คุณอ้อย; a return needs a reason and resubmit restarts at the head', async (t) => {
  const ctx = await setup(t);
  const { call, act, attach } = ctx;
  const p = (await call('', 'POST', req({ items: [item({ brand: '' })] }))).data;
  assert.equal((await act(p.id, 'submit', { head_uid: 'H' })).status, 400, 'ฟอร์มไม่ครบส่งไม่ได้');
  await call(`/${p.id}`, 'PUT', req());
  assert.equal((await act(p.id, 'submit', { head_uid: 'S' })).status, 400, 'หัวหน้าต้องเป็น role หัวหน้า');
  await act(p.id, 'submit', { head_uid: 'H' });
  assert.equal((await act(p.id, 'o_approve', {}, 'O')).status, 400, 'คุณโอยังไม่ถึงคิว');
  await act(p.id, 'head_approve', {}, 'H');
  assert.equal((await act(p.id, 'paper_pass', {}, 'LIN')).status, 400, 'พี่หลินยังไม่ถึงคิว');
  assert.equal((await act(p.id, 'o_return', {}, 'O')).status, 400, 'ต้องมีเหตุผล');
  const ret = (await act(p.id, 'o_return', { reason: 'ราคาเป้าหมายต่ำไป' }, 'O')).data;
  assert.equal(ret.status, 'returned');
  assert.equal(ret.returned_from, 'pending_o');
  await call(`/${p.id}`, 'PUT', req({ items: [item({ targetPrice: '190' })] }));
  assert.equal((await act(p.id, 'submit', {})).data.status, 'pending_head', 'ส่งใหม่เริ่มที่หัวหน้า');
  await act(p.id, 'head_approve', {}, 'H');
  await act(p.id, 'o_approve', {}, 'O');
  assert.equal((await act(p.id, 'paper_pass', {}, 'LIN')).status, 400, 'ต้องแนบสแกนก่อน');
  assert.equal((await act(p.id, 'paper_return', { reason: 'คุณอ้อยให้แก้' }, 'LIN')).data.status, 'returned');
  assert.equal((await call(`/${p.id}`)).data.doc_no.endsWith('-001'), true, 'ส่งใหม่ใช้เลขเดิม');
});

test('RD ask/reply loop and reject; cost accounting ask loop', async (t) => {
  const ctx = await setup(t);
  const { act, attach } = ctx;
  const p = await toRd(ctx);
  assert.equal((await act(p.id, 'rd_ask', {}, 'RD')).status, 400, 'ต้องบอกสิ่งที่ต้องการ');
  const ask = (await act(p.id, 'rd_ask', { reason: 'ขอขนาดไส้ที่ลูกค้าต้องการ' }, 'RD')).data;
  assert.equal(ask.status, 'info_sales');
  assert.equal(ask.flags.question, 'ขอขนาดไส้ที่ลูกค้าต้องการ');
  assert.equal((await act(p.id, 'sales_reply', { reason: '22 มม.' }, 'S2')).status, 403);
  assert.equal((await act(p.id, 'sales_reply', { reason: '22 มม.' })).data.status, 'rd_queue');
  await act(p.id, 'rd_accept', {}, 'RD');
  await attach(p.id, 'draft_spec', 'RD');
  await act(p.id, 'rd_draft_spec', {}, 'RD');
  assert.equal((await act(p.id, 'acct_ask', { reason: 'ขอสูตรเนื้อ' }, 'CA')).data.status, 'cost_info');
  assert.equal((await act(p.id, 'rd_reply', { reason: 'หมู 70%' }, 'RD')).data.status, 'costing');

  const p2 = await toRd(ctx);
  const rj = (await act(p2.id, 'rd_reject', { reason: 'เครื่องจักรทำไม่ได้' }, 'RD')).data;
  assert.equal(rj.status, 'cancelled');
  assert.equal(rj.cancel_reason, 'เครื่องจักรทำไม่ได้');
});

test('internal review / customer / spec loops go back to RD; terminate paths', async (t) => {
  const ctx = await setup(t);
  const { act, attach } = ctx;
  const p = await toRd(ctx);
  await act(p.id, 'rd_accept', {}, 'RD');
  await attach(p.id, 'draft_spec', 'RD'); await act(p.id, 'rd_draft_spec', {}, 'RD');
  await act(p.id, 'acct_cost', { amount: 100 }, 'CA'); await act(p.id, 'rd_send', {}, 'RD');
  await act(p.id, 'sales_check', { decision: 'ok' });
  const fx = (await act(p.id, 'o_check', { decision: 'fix', reason: 'ทุนสูงไป' }, 'O')).data;
  assert.equal(fx.status, 'rd_dev', 'คุณโอไม่ผ่าน → RD ปรับ');
  assert.deepEqual(fx.flags, {}, 'ผลตรวจเดิมถูกล้าง');
  await attach(p.id, 'draft_spec', 'RD'); await act(p.id, 'rd_draft_spec', {}, 'RD');
  await act(p.id, 'acct_cost', { amount: 95 }, 'CA'); await act(p.id, 'rd_send', {}, 'RD');
  assert.equal((await act(p.id, 'sales_check', { decision: 'fix', reason: 'สีซีด' })).data.status, 'rd_dev', 'Sales ไม่ผ่าน → RD ปรับ');
  await attach(p.id, 'draft_spec', 'RD'); await act(p.id, 'rd_draft_spec', {}, 'RD');
  await act(p.id, 'acct_cost', { amount: 95 }, 'CA'); await act(p.id, 'rd_send', {}, 'RD');
  await act(p.id, 'sales_check', { decision: 'ok' }); await act(p.id, 'o_check', { decision: 'ok' }, 'O');
  await act(p.id, 'to_customer', {});
  assert.equal((await act(p.id, 'feedback', { decision: 'revise' })).status, 400, 'ไม่ผ่านต้องมีความเห็น');
  const rv = (await act(p.id, 'feedback', { decision: 'revise', feedback: 'เค็มไป' })).data;
  assert.equal(rv.status, 'rd_dev', 'ลูกค้าไม่ผ่าน → RD ปรับ ไม่ต้องอนุมัติใหม่');
  assert.equal(rv.doc_no.endsWith('-001'), true);
  await attach(p.id, 'draft_spec', 'RD'); await act(p.id, 'rd_draft_spec', {}, 'RD');
  await act(p.id, 'acct_cost', { amount: 95 }, 'CA'); await act(p.id, 'rd_send', {}, 'RD');
  await act(p.id, 'sales_check', { decision: 'ok' }); await act(p.id, 'o_check', { decision: 'ok' }, 'O');
  await act(p.id, 'to_customer', {});
  assert.equal((await act(p.id, 'feedback', { decision: 'pass' })).data.test.rounds.length, 2, 'เก็บผลลูกค้าทุกรอบ');
  await act(p.id, 'first_lot', { kg: 50, forecast: [{ month: '2027-02', kg: 200 }] });
  await attach(p.id, 'prod_spec', 'RD'); await act(p.id, 'rd_prod_spec', {}, 'RD');
  assert.equal((await act(p.id, 'customer_spec', { decision: 'fix', reason: 'ขอแพ็ค 1 กก.' })).data.status, 'prod_spec', 'ลูกค้าให้แก้ → วน RD');
  await attach(p.id, 'prod_spec', 'RD'); await act(p.id, 'rd_prod_spec', {}, 'RD');
  await act(p.id, 'customer_spec', { decision: 'pass' });
  await act(p.id, 'acct_final', { amount: 98 }, 'CA');
  await act(p.id, 'price_propose', { price: 150 });
  assert.equal((await act(p.id, 'price_decide', { decision: 'renegotiate', reason: 'ต่ำไป' }, 'O')).data.status, 'price_quote');
  await act(p.id, 'price_propose', { price: 160 });
  assert.equal((await act(p.id, 'price_decide', { decision: 'respec', reason: 'ลดทุน' }, 'O')).data.status, 'prod_spec', 'ปรับ spec → ⑭');
  await attach(p.id, 'prod_spec', 'RD'); await act(p.id, 'rd_prod_spec', {}, 'RD');
  assert.equal((await act(p.id, 'customer_spec', { decision: 'cancel', reason: 'ลูกค้าเลิก' })).data.status, 'cancelled');

  const p2 = await toRd(ctx);
  await toCustomer(ctx, p2.id);
  assert.equal((await act(p2.id, 'feedback', { decision: 'cancel', feedback: 'ลูกค้าไม่สนใจแล้ว' })).data.status, 'cancelled');
  const p3 = await toRd(ctx);
  await act(p3.id, 'rd_accept', {}, 'RD');
  await attach(p3.id, 'draft_spec', 'RD'); await act(p3.id, 'rd_draft_spec', {}, 'RD');
  await act(p3.id, 'acct_cost', { amount: 300 }, 'CA'); await act(p3.id, 'rd_send', {}, 'RD');
  assert.equal((await act(p3.id, 'o_check', { decision: 'cancel', reason: 'ทุนสูงเกินตลาด' }, 'O')).data.status, 'cancelled', 'คุณโอยุติได้');
});

test('visibility: other sales cannot see, admin can act on behalf (logged)', async (t) => {
  const ctx = await setup(t);
  const { call, act } = ctx;
  const p = (await call('', 'POST', req())).data;
  assert.equal((await call(`/${p.id}`, 'GET', null, 'S2')).status, 403);
  assert.equal((await call('', 'GET', null, 'S2')).data.length, 0);
  assert.equal((await call('', 'GET', null, 'LIN')).data.length, 1, 'ผู้รับผิดชอบขั้นเห็นทั้งหมด');
  await act(p.id, 'submit', { head_uid: 'H' });
  assert.equal((await call('', 'GET', null, 'H')).data[0].awaiting_me, true);
  const ad = (await act(p.id, 'head_approve', {}, 'AD')).data;
  assert.equal(ad.status, 'pending_o');
  assert.match(ad.logs.at(-1).detail, /แอดมินทำแทน/);
  assert.equal((await call(`/${p.id}`, 'DELETE')).status, 400, 'ส่งแล้วลบไม่ได้');
});
