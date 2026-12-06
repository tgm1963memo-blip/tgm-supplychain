const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMigrations } = require('../db/migrations');
const { salesSummary } = require('../lib/dashboardSummary');

// endpoint Dashboard ที่หนักคำนวณใน worker thread (lib/readPool.js, 2026-12-06) — ผลต้องเท่ากับคำนวณบน thread หลักทุกตัว
// worker เปิด DB จาก DB_PATH เอง จึงต้องเป็นไฟล์จริง (ไม่ใช่ :memory:)
test('read pool returns the same Dashboard payloads as computing inline, and passes 400s through', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readpool-'));
  const file = path.join(dir, 'tgm.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  runMigrations(db);
  const ins = db.prepare(`INSERT INTO v_sales_overview_sales_monthly (ym, company, slm_owner, corporate, cust_code, cust_name, prod_code, prod_name, qty, amount, invoice_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ins.run('2026-10', 'TSS', '101', 'เครือ A', 'C1', 'ลูกค้า 1', 'P1', 'สินค้า 1', 10, 1000, 2);
  ins.run('2026-11', 'TSS', '101', 'เครือ A', 'C2', 'ลูกค้า 2', 'P2', 'สินค้า 2', 5, 700, 1);
  ins.run('2026-11', 'TGM', '205', '', 'C3', 'ลูกค้า 3', 'P1', 'สินค้า 1', 3, 300, 1);
  db.prepare(`INSERT INTO invoice_sales_monthly (company, ym, cust_code, slm_code, amount) VALUES ('TSS', '2026-11', 'C2', '101', 700)`).run();
  const user = { uid: 'SADM', role: 'superadmin', department: '', slm_codes: '', bplus_codes: '', can_see_cost: 0, is_active: 1 };

  const prev = process.env.DB_PATH;
  process.env.DB_PATH = file;
  const { createReadPool } = require('../lib/readPool');
  const pool = createReadPool({ size: 2 });
  try {
    const q = { startYm: '2026-01', endYm: '2026-12' };
    const viaPool = await pool.run('summary', { query: q, user });
    assert.deepEqual(viaPool, JSON.parse(JSON.stringify(salesSummary(db, q, user))));
    assert.equal(viaPool.totalAmount, 2000);

    const execQ = { from: '2026-11', to: '2026-11', consi: '1', co: 'all' };
    const inline = require('../routes/dashboardExec')(db).execPayload(execQ, user);
    assert.deepEqual(await pool.run('exec', { query: execQ, user }), JSON.parse(JSON.stringify(inline)));

    await assert.rejects(pool.run('summary', { query: { startYm: 'x' }, user }), (e) => e.status === 400);
    await assert.rejects(pool.run('exec', { query: { from: '2026-11' }, user }), (e) => e.status === 400);
  } finally {
    await pool.close();
    process.env.DB_PATH = prev;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
