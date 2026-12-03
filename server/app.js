const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('path');

const { makeCrudRouter } = require('./lib/crud');
const { cacheJson } = require('./lib/responseCache');
const { requireAuth, requireRole } = require('./middleware/auth');
const usersRoutes = require('./routes/users');

const ARCHIVE_COMPANY = {
  'TSS-67': 'TSS',
  'TSS-68': 'TSS',
  'TSSN-67': 'TSS-NV',
  'TSSN-68': 'TSS-NV',
  'CONSI-67': 'CONSI',
};

function normalizeCompanyScope(value) {
  const s = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith('TGM')) return 'TGM';
  if (s.startsWith('CONSI')) return 'CONSI';
  if (s === 'TSSNV' || s.startsWith('TSSN') || s.includes('NV')) return 'TSSNV';
  if (s.startsWith('TSS')) return 'TSS';
  return s || 'TSS';
}

function dedupeArchiveRows(rows, keyFields) {
  const keyOf = (row, company) => [normalizeCompanyScope(company || row.company), ...keyFields.map((k) => String(row[k] ?? '').trim())].join('|');
  const primaryKeys = new Set();
  for (const row of rows || []) {
    const raw = String(row.company || '').trim().toUpperCase();
    if (ARCHIVE_COMPANY[raw]) continue;
    primaryKeys.add(keyOf(row, raw));
  }
  return (rows || []).filter((row) => {
    const raw = String(row.company || '').trim().toUpperCase();
    const canonical = ARCHIVE_COMPANY[raw];
    if (!canonical) return true;
    return !primaryKeys.has(keyOf(row, canonical));
  });
}

// NOTE on route naming: paths below intentionally match the exact Supabase table/view names used
// throughout index.html's `.from('table_name')` calls (snake_case, not REST-ish kebab-case) —
// the client's makeLocalClient() shim builds URLs as `${API_BASE}/${table}`, so the two must agree.
function buildApp(db, opts = {}) {
  const { triggerSyncNow } = opts;
  const app = express();
  const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

  // Temporary outer gate for exposing this server through a tunnel for remote testing (2026-07-17,
  // requested by user) — set TUNNEL_ACCESS_PASSWORD to require HTTP Basic Auth on every request
  // ahead of the app's own login; leave it unset for normal LAN operation (no extra prompt). Remove
  // the env var (or restart without it set) once the tunnel test is done.
  if (process.env.TUNNEL_ACCESS_PASSWORD) {
    const expected = 'Basic ' + Buffer.from(`tgm:${process.env.TUNNEL_ACCESS_PASSWORD}`).toString('base64');
    app.use((req, res, next) => {
      if (req.headers.authorization === expected) return next();
      res.set('WWW-Authenticate', 'Basic realm="TGM Supply Chain (testing)"');
      res.status(401).send('Authentication required');
    });
  }

  app.use(cors({ origin: allowedOrigins.length ? allowedOrigins : true }));
  // Confirmed live 2026-08-26 (user reported "the whole system feels slow"): every JSON response from
  // every endpoint was being sent uncompressed — curl with Accept-Encoding: gzip,br got no
  // Content-Encoding back at all. That compounds with the current temporary Cloudflare tunnel's
  // measured ~87ms/request overhead (vs ~1.4ms hitting the server directly on localhost) — smaller
  // payloads matter more when every byte crosses that hop. threshold skips tiny responses (health
  // checks etc.) where gzip's own overhead isn't worth it; level 6 is zlib's default speed/ratio
  // balance, appropriate for the DB PC's modest CPU.
  app.use(compression({ threshold: 1024, level: 6 }));
  // log คำขอที่ช้า (2026-11-23, ผู้ใช้แจ้ง "เข้าแต่ละเมนูโหลดนานมาก") — เก็บหลักฐานจากระบบจริงว่า endpoint ไหนช้า
  // เขียนลง stdout ของ service (service-stdout.log) · เฉพาะ path (ตัด query ทิ้ง กันข้อมูลลูกค้าไปอยู่ใน log) + uid/role
  const SLOW_MS = Number(process.env.SLOW_REQUEST_MS || 1500);
  app.use((req, res, next) => {
    const t0 = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (ms >= SLOW_MS) console.log(`[slow] ${Math.round(ms)}ms ${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${res.getHeader('X-Cache') || ''} uid=${req.user?.uid || '-'} role=${req.user?.role || '-'} at=${new Date().toISOString()}`);
    });
    next();
  });
  // รายงาน LINE รายสัปดาห์ (2026-11-13, routes/lineReport.js): webhook ต้องได้ body ดิบไว้ตรวจลายเซ็น → mount ก่อน express.json()
  // รูปรายงานเปิดได้โดยไม่ล็อกอิน (LINE เป็นผู้ดึงรูป) — URL มี token สุ่ม 128 บิต
  const lineReport = require('./routes/lineReport');
  app.use('/api/line/webhook', lineReport.webhookRouter(db));
  app.get('/public/line-reports/:token/:n.png', lineReport.publicImage);
  app.use(express.json({ limit: '5mb' }));

  // tss-wms local backend (Supabase-compatible, /wms/*) — off until WMS_DB_PATH/WMS_JWT_SECRET are set. See wms/index.js.
  const wms = require('./wms').mountWms(app);

  // Serves only this one file (never a directory listing) so index.html can be opened through the
  // same tunnel/port as the API — do not switch this to express.static() on the repo root, which
  // would also expose server/.env, server/db/tgm.db, and the rest of the source tree over HTTP.
  app.get('/shared/approval-workflow.js', (req, res) => res.sendFile(path.join(__dirname, '..', 'shared', 'approval-workflow.js')));
  app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(__dirname, '..', 'index.html')));

  app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

  app.use('/api/auth', require('./routes/auth')(db));
  app.use('/api/auth', require('./routes/passwordReset')(db));
  app.use('/api/perms', require('./routes/perms')(db));
  app.use('/api/vision', require('./routes/vision')(db));

  const { scUsers, safeView } = usersRoutes(db);
  app.use('/api/sc_users', scUsers);
  app.use('/api/v_sc_users_safe', safeView);

  const authed = requireAuth(db);
  // Master-data writes (product/customer/salesman overlays, product parent-child mapping) are
  // restricted to these roles — sc_users.role is free-text with no enum; only 'superadmin' has any
  // real row today (the seeded SADM user). Create a role='planning' user to exercise the 403 path.
  const MASTER_DATA_ROLES = ['superadmin', 'admin', 'planning', 'planning_manager', 'planning_officer', 'planning_worker'];
  // FIXED (2026-09-13, /code-review): po_emails' PATCH (change status new/imported/ignored) had no
  // role gate at all — moved the mount here (was above, before MASTER_DATA_ROLES existed) so it can
  // reuse the same Planner-facing role list tgm-wms's PO review flow already implies.
  app.use('/api/po_emails', require('./routes/poEmails')(db, MASTER_DATA_ROLES));
  // ยอด Express ที่ tgm-wms freeze ไว้รายวัน (ย้ายมาจาก Supabase 2026-09-28) — เขียน/ลบต้องมี token ผู้ใช้ tgm-wms ด้วย
  app.use('/api/express_stock_snapshots', authed, require('./routes/expressSnapshots')(db, wms));
  app.use('/api/invoice_detail', authed, require('./routes/invoiceDetail')(db));
  app.use('/api/sales_targets', authed, require('./routes/salesTargets')(db));
  // Dashboard ผู้บริหาร (2026-10-03): ยอดตามช่วงเวลา / 8 หมวดลูกค้า / Top 20 + KG — routes/dashboardExec.js
  app.use('/api/dashboard', authed, require('./routes/dashboardExec')(db));
  app.use('/api/line_report', authed, requireRole('superadmin', 'admin'), lineReport.adminRouter(db));
  // ยอดรายสาขาห้าง (ห้อง SKU) แทนยอด DC ในมุมมองราย Sales (2026-10-07) — routes/chainSales.js
  app.use('/api/chain_sales', require('./routes/chainSales')(db));
  app.use('/api/sales_teams', require('./routes/salesTeams')(db)); // ทีมขาย + สิทธิ์ดูยอด (2026-10-03)
  // สิทธิ์เขียนใบโปรร่าง (promo_drafts, 2026-09-03) — ให้ตรงกับ role ที่เข้าหน้า promo_history ได้อยู่แล้ว
  // (MASTER_DATA_ROLES ด้านบนไม่มี role ฝ่ายขายเลย ใช้ไม่ได้กับฟีเจอร์นี้)
  const PROMO_DRAFT_ROLES = ['superadmin', 'admin', 'sales_manager', 'sales_officer', 'sales_worker', 'sales'];
  // สิทธิ์เขียนของตัวอย่าง (sample_requests, 2026-09) — หน้านี้ให้ทั้งฝ่ายขาย (สร้าง/อนุมัติ) และฝ่าย
  // planning/warehouse (เตรียม/จัดส่ง) เขียนได้ ต้องรวม role ทั้งสองฝั่ง (MASTER_DATA_ROLES ไม่มี role
  // ฝ่ายขาย/คลังเลย ใช้ไม่ได้กับฟีเจอร์นี้เหมือนกับ PROMO_DRAFT_ROLES ด้านบน)
  const SAMPLE_REQUEST_ROLES = ['superadmin', 'admin', 'manager',
    'sales', 'sales_manager', 'sales_officer', 'sales_worker',
    'planning', 'planning_manager', 'planning_officer', 'planning_worker', 'warehouse'];
  // สิทธิ์เขียนข้อมูลลูกค้า/ไฟล์แนบ (custreg_subs, custreg_attachments, 2026-09) — ตรงกับ canCreate ใน
  // pgSample()-style gate ของหน้านี้เอง (index.html: sales/manager/superadmin สร้างได้ — ไม่มี planning/
  // warehouse เกี่ยวข้องกับฟีเจอร์นี้ ต่างจาก sample_requests)
  const CUSTREG_ROLES = ['superadmin', 'admin', 'manager', 'sales', 'sales_manager', 'sales_officer', 'sales_worker'];
  // แก้ workflow config (pgCrWorkflowSettings) เป็นงาน admin ล้วนๆ แยกจากสิทธิ์สร้างคำขอปกติ
  const APPROVAL_WORKFLOW_ROLES = ['superadmin', 'admin', 'manager'];

  // ADDED (2026-08-20 ตามที่ผู้ใช้ระบุ "โหลดใหม่ทันทีเลยได้ไหม" หลังพบ Z:\ExpressI หลุดชั่วคราวแล้วต่อกลับมา):
  // ปกติไม่มีทางสั่ง sync ทันทีได้เลย ต้องรอ cron ทุก 5 นาที — เปิด endpoint นี้ให้เรียก worker เดิมได้ตามต้องการ
  // แทน (ดู server.js's triggerSyncNow) กัน authed เฉยๆ ไม่จำกัด MASTER_DATA_ROLES เหมือนตารางอื่นด้านล่าง
  // เพราะผู้เรียกจริงมีแค่ tgm-wms เดียว (ผ่าน WMSAPI service account, role='service_readonly') และฝั่ง
  // tgm-wms เองก็กด ADMIN/SUPER_ADMIN เท่านั้นถึงจะเห็นปุ่มนี้อยู่แล้ว — การ resync ไม่ใช่การเขียนทับ master
  // data ใดๆ เป็นแค่รันงานเดิมที่ cron ทำอัตโนมัติทุก 5 นาทีอยู่แล้วให้เร็วขึ้นเท่านั้น ไม่มีความเสี่ยงเพิ่ม
  app.post('/api/admin/sync_now', authed, async (req, res) => {
    if (!triggerSyncNow) return res.status(501).json({ error: 'sync trigger not wired up on this server instance' });
    try {
      await triggerSyncNow();
      res.json({ ok: true });
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });

  // ── mirror tables (sourced from Express DBF import) — read-only from the app's perspective.
  //    Edits belong in the overlay tables below (customer_profiles/sku_settings/salesmen_profiles/
  //    consi_bom_master); a write here would just be silently reverted by the next 5-minute sync,
  //    so these mounts no longer expose write verbs at all. ──
  app.use('/api/products', authed, makeCrudRouter(db, 'products', {
    pk: 'code',
    fields: ['code', 'name', 'group_name', 'unit', 'lead_time', 'moq', 'min_stock', 'shelf_life', 'plant', 'is_active', 'note', 'standard_price', 'price_company', 'created_date', 'first_movement_date'],
    readOnly: true,
  }));

  // ใบสั่งซื้อ Express สำหรับหน้ารับของเข้าของ tss-wms — ดู syncExpressPoLines() ใน jobs/importFromExpress.js
  app.use('/api/express_po_lines', authed, makeCrudRouter(db, 'express_po_lines', {
    pk: 'id',
    fields: ['id', 'company', 'po_no', 'seq', 'po_date', 'due_date', 'supplier_code', 'supplier_name', 'sku', 'sku_name', 'unit', 'loc_code', 'ordered_qty', 'cancelled_qty', 'remain_qty', 'doc_status', 'updated_at'],
    orderBy: 'due_date',
    readOnly: true,
  }));

  // สิทธิ์การเห็นลูกค้า/ยอดขาย/ใบโปร ฝั่ง server (2026-10-06) — ดู lib/customerScope.js
  const cs = require('./lib/customerScope');
  const scopeOf = req => cs.resolveScope(db, req.user);
  const factScope = cols => req => cs.factSql(scopeOf(req), cols);
  const custScope = col => req => cs.custSql(scopeOf(req), col);
  // ยอดขาย: ตัดลูกค้าที่ไม่นับเป็นยอดขาย (บริษัทในเครือ + Shop ของบริษัท, 2026-10-14) ทุกผู้ใช้ — lib/nonSales.js
  const ns = require('./lib/nonSales');
  const salesScope = cols => req => ns.withExclude(db, cs.factSql(scopeOf(req), cols), cols.cust);
  // ตารางที่มีแต่รหัส Sales ไม่มีรหัสลูกค้า (sales_history / v_sales_history_company) — เห็นเฉพาะรหัส Sales ที่ดูได้
  const slmScope = col => req => { const s = scopeOf(req); return s.all ? null : { sql: `${col} IN (SELECT value FROM json_each(?))`, params: [JSON.stringify(s.slmCodes || [])] }; };

  app.use('/api/customers', authed, makeCrudRouter(db, 'customers', {
    pk: 'code',
    fields: ['code', 'name', 'cust_group', 'slm_id', 'is_active', 'addr_branch'],
    readOnly: true,
    // ownCustCodes = ลูกค้าตามรหัส Sales + เจ้า MT + ลูกค้าที่ขายจริงตามใบกำกับ (2026-10-12 — lib/customerScope.js)
    scope: custScope('code'),
  }));

  app.use('/api/salesmen', authed, makeCrudRouter(db, 'salesmen', {
    pk: 'slm_id',
    fields: ['slm_id', 'name'],
    readOnly: true,
  }));

  // FIXED (2026-08-05, security review): unlike every sibling Express-mirrored table above, this
  // one was missing `readOnly: true` — any authenticated bearer token (including the leaked
  // read-only WMSAPI service account) could POST/PATCH/DELETE rows here, silently reverted only by
  // the next 5-minute sync in the meantime. Read paths (GET) are completely unaffected.
  app.use('/api/sales_history', authed, makeCrudRouter(db, 'sales_history', {
    pk: 'id',
    fields: ['slm_id', 'sku', 'ym', 'qty', 'amount'],
    touch: [],
    readOnly: true,
    scope: slmScope('slm_id'), // 2026-10-28, security review — ช่องเดียวกับ v_sales_history_company
  }));

  app.use('/api/sales_transactions', authed, makeCrudRouter(db, 'sales_transactions', {
    pk: 'id',
    fields: ['company', 'tx_date', 'sku', 'cust_code', 'slm_id', 'qty', 'amount', 'so_ref'],
    touch: [],
    readOnly: true,
    // กรองสิทธิ์อย่างเดียว ไม่ตัดลูกค้า nonSales (ผู้ไม่ถูกจำกัดได้ข้อมูลเท่าเดิม)
    scope: req => cs.factSql(scopeOf(req), { cust: 'cust_code', slm: 'slm_id' }),
  }));

  // ยอดขายจริง + ยอดเคลื่อนไหวอื่นต่อ SKU × เดือน สำหรับหน้า ABC Analysis ของ tgm-wms (2026-10-16 ผู้ใช้แจ้ง SKU
  // 10090-661 ขายจริง ก.ค.–ต.ค. 69 รวม 210 กก. แต่หน้า ABC บอกไม่มียอดขาย) — sales_history สร้างจากใบสั่งขาย (OESO)
  // ซึ่งตั้งแต่ ก.ค. 69 รายการขายของ TSS ส่วนใหญ่ไม่ผ่าน SO แล้ว (SO lines หาย ~80%) จึงใช้ sales_lines_monthly
  // (STCRD ใบกำกับจริง, qty = หน่วยสต็อก) แทน — ไม่รวม CONSI (ยอดฝากขายนับผ่าน consi_out แทน) และ BP-* (B-Plus
  // คนละบริษัท) · TSS-67 (แฟ้มปี 2567) มีข้อมูลล้น ม.ค.–เม.ย. 68 ซ้ำกับ TSS-68 จึงตัด TSS-67 เฉพาะก่อน 2025
  // ยอดเคลื่อนไหวอื่นจาก stock_movements_daily (มีตั้งแต่แฟ้ม TSS ปีปัจจุบัน): conv_out = ถูกใช้เป็นวัตถุดิบแปลง (FF
  // ฝั่งออก), other_out = ตัดจ่าย/ปรับลดอื่นๆ, consi_out = โอนเข้าคลังฝากขาย 03/04/05 — การโอนระหว่างคลังภายในไม่นับ
  // GET ?from=YYYY-MM&to=YYYY-MM → [{ sku, ym, sales_qty, sales_amount, conv_out, other_out, consi_out }]
  app.get('/api/abc_sku_monthly', authed, (req, res) => {
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!/^\d{4}-\d{2}$/.test(from) || !/^\d{4}-\d{2}$/.test(to) || from > to) return res.status(400).json({ error: 'from/to ต้องเป็น YYYY-MM และ from ≤ to' });
    const sales = db.prepare(`SELECT sku, ym, SUM(qty) AS q, SUM(amount) AS a FROM sales_lines_monthly
      WHERE ym >= ? AND ym <= ? AND company <> 'CONSI' AND company NOT LIKE 'BP-%'
        AND NOT (company = 'TSS-67' AND ym >= '2025-01')
      GROUP BY sku, ym`).all(from, to);
    const moves = db.prepare(`SELECT sku, substr(day, 1, 7) AS ym,
        SUM(CASE WHEN converted_qty < 0 THEN -converted_qty ELSE 0 END) AS conv_out,
        SUM(CASE WHEN other_qty < 0 THEN -other_qty ELSE 0 END) AS other_out,
        SUM(CASE WHEN warehouse IN ('03','04','05') AND transferred_qty > 0 THEN transferred_qty ELSE 0 END) AS consi_out
      FROM stock_movements_daily WHERE day >= ? AND day < ?
      GROUP BY sku, substr(day, 1, 7)`).all(`${from}-01`, `${to}-32`);
    const out = new Map();
    const row = (sku, ym) => {
      const k = `${sku}|${ym}`;
      if (!out.has(k)) out.set(k, { sku, ym, sales_qty: 0, sales_amount: 0, conv_out: 0, other_out: 0, consi_out: 0 });
      return out.get(k);
    };
    for (const r of sales) { const o = row(r.sku, r.ym); o.sales_qty += Number(r.q) || 0; o.sales_amount += Number(r.a) || 0; }
    for (const r of moves) {
      if (!r.conv_out && !r.other_out && !r.consi_out) continue;
      const o = row(r.sku, r.ym);
      o.conv_out += Number(r.conv_out) || 0; o.other_out += Number(r.other_out) || 0; o.consi_out += Number(r.consi_out) || 0;
    }
    res.json([...out.values()]);
  });

  app.use('/api/outbound_orders', authed, makeCrudRouter(db, 'outbound_orders', {
    pk: 'id',
    fields: ['id', 'company', 'order_no', 'order_date', 'dlv_date', 'cust_code', 'slm_id', 'doc_status', 'total'],
    readOnly: true,
  }));

  app.use('/api/outbound_lines', authed, makeCrudRouter(db, 'outbound_lines', {
    pk: 'id',
    fields: ['order_id', 'seq_num', 'sku', 'qty', 'unit_price', 'line_value'],
    touch: [],
    readOnly: true,
  }));

  app.use('/api/sales_line_components', authed, makeCrudRouter(db, 'sales_line_components', {
    pk: 'id',
    fields: ['company', 'order_id', 'order_no', 'seq_num', 'parent_sku', 'child_code', 'child_name', 'child_qty', 'note', 'updated_at'],
    touch: [],
    readOnly: true,
  }));

  // stock is written only by the DBF import job — read-only, per-warehouse rows.
  // FIXED (2026-08-03): this used to be a hand-rolled handler that only understood a bare `eq.`
  // prefix (stripped via regex) — any other operator (confirmed broken: `warehouse=in.(09,14,...)`,
  // used by tgm-wms's getReservedStock() for the Stock Summary "SO จอง" column) got bound as a
  // literal, useless string comparison and silently returned zero rows every time, with no error
  // anywhere in the chain. It also dropped ORDER BY direction (`.desc`/`.asc` suffix) and ignored
  // limit/offset entirely. Switched to the same makeCrudRouter+pgQuery machinery every other
  // read-only synced table already uses (stock_movements_daily et al, right below) — that machinery
  // already correctly implements eq/neq/gt/gte/lt/lte/in/is/not, direction-aware ORDER BY, and real
  // LIMIT/OFFSET. No composite-PK issue: the readOnly router never touches `pk` at all (GET only).
  app.use('/api/stock', authed, makeCrudRouter(db, 'stock', {
    pk: 'sku',
    fields: ['sku', 'warehouse', 'qty', 'unit', 'last_updated'],
    orderBy: 'sku',
    readOnly: true,
  }));

  // Daily stock movement ledger (Express's real STCRD.DBF stock-card log) — see db/schema.sql and
  // syncStockMovements() in importFromExpress.js for the category/sign mapping.
  app.use('/api/stock_movements_daily', authed, makeCrudRouter(db, 'stock_movements_daily', {
    pk: 'sku',
    fields: ['sku', 'warehouse', 'day', 'received_qty', 'sold_qty', 'converted_qty', 'transferred_qty', 'other_qty', 'pm_qty', 'wms_received_qty'],
    readOnly: true,
  }));

  // WMS's own stock-movement report (tgm-wms, a separate app) — same STCRD.DBF source as above,
  // re-categorized to their spec. Consumed cross-app over this same authed API (Bearer token from
  // a dedicated read-only service account) rather than mirrored into WMS's own database.
  app.use('/api/wms_stock_movements_daily', authed, makeCrudRouter(db, 'stock_movements_wms_daily', {
    pk: 'sku',
    fields: ['sku', 'day', 'received_qty', 'general_sale_qty', 'consi_qty', 'transfer_qty', 'converted_qty', 'reserved_qty', 'return_qty', 'writeoff_qty', 'received_value', 'dispatched_qty'],
    readOnly: true,
  }));

  // ห้องสต็อกเพิ่มเติม (2026-10-22, SHOP3) — 3 ตารางด้านบนในแบบมีคอลัมน์ company · tgm-wms เรียกพร้อม company=eq.SHOP3
  // (ดู syncExtraStockCompany ใน importFromExpress.js)
  app.use('/api/company_stock', authed, makeCrudRouter(db, 'company_stock', {
    pk: 'sku',
    fields: ['company', 'sku', 'warehouse', 'qty', 'unit', 'last_updated'],
    orderBy: 'sku',
    readOnly: true,
  }));
  app.use('/api/company_stock_movements_daily', authed, makeCrudRouter(db, 'company_stock_movements_daily', {
    pk: 'sku',
    fields: ['company', 'sku', 'warehouse', 'day', 'received_qty', 'sold_qty', 'converted_qty', 'transferred_qty', 'other_qty', 'pm_qty', 'wms_received_qty'],
    readOnly: true,
  }));
  app.use('/api/company_wms_stock_movements_daily', authed, makeCrudRouter(db, 'company_stock_movements_wms_daily', {
    pk: 'sku',
    fields: ['company', 'sku', 'day', 'received_qty', 'general_sale_qty', 'consi_qty', 'transfer_qty', 'converted_qty', 'reserved_qty', 'return_qty', 'writeoff_qty', 'received_value', 'dispatched_qty'],
    readOnly: true,
  }));


  // Invoice-level STCRD lines for tax-invoice fallback in tgm-wms route billing.
  app.use('/api/invoice_lines', authed, makeCrudRouter(db, 'invoice_lines', {
    pk: 'doc_num',
    fields: ['company', 'doc_num', 'seq_num', 'doc_date', 'sku', 'sku_name', 'warehouse', 'qty', 'unit_code', 'unit_factor', 'line_value', 'ref_num', 'updated_at'],
    readOnly: true,
  }));

  // FF (แปลงสินค้า) document lines from STCRD — tgm-wms checks the FF number on a conversion order.
  app.use('/api/conversion_doc_lines', authed, makeCrudRouter(db, 'conversion_doc_lines', {
    pk: 'doc_num',
    fields: ['doc_num', 'seq_num', 'doc_date', 'sku', 'sku_name', 'warehouse', 'direction', 'qty', 'unit_code', 'updated_at'],
    readOnly: true,
  }));

  // Child SKU rows parsed from ARTRNRM for invoice 90022 parent lines.
  app.use('/api/invoice_line_components', authed, makeCrudRouter(db, 'invoice_line_components', {
    pk: 'id',
    fields: ['company', 'doc_num', 'seq_num', 'parent_sku', 'source_doc_num', 'source_seq_num', 'child_code', 'child_name', 'child_qty', 'note', 'updated_at'],
    touch: [],
    readOnly: true,
  }));

  // ── app-owned operational tables (written directly from the web UI, never synced to Express) ──
  app.use('/api/customer_profiles', authed, makeCrudRouter(db, 'customer_profiles', {
    pk: 'code',
    // gp_pct added 2026-09-16: ใบเคาะราคา's per-line GP% now defaults from here (customer master)
    // instead of being typed from scratch every time — see index.html's draftLineField().
    fields: ['code', 'name', 'corporate', 'category', 'branch', 'slm', 'edited_by', 'gp_pct',
      'corp_source', 'corp_confidence', 'corp_confirmed', 'corp_confirmed_by', 'corp_confirmed_at', 'updated_at',
      // หมวดลูกค้าผู้บริหาร (2026-10-03) — ดู lib/execChannel.js
      'exec_channel', 'exec_channel_source',
      // ประเภทธุรกิจ (2026-10-07) — ดู lib/businessType.js
      'business_type', 'business_type_source',
      // กลุ่มลูกค้าฝั่ง Sales (2026-10-12) — แยกจาก corporate/category/exec_channel ของผู้บริหาร
      'sales_category', 'sales_group', 'sales_group_by'],
    writeRoles: MASTER_DATA_ROLES,
    scope: custScope('code'),
  }));

  app.use('/api/salesmen_profiles', authed, makeCrudRouter(db, 'salesmen_profiles', {
    pk: 'slm_id',
    fields: ['slm_id', 'display_name', 'nickname', 'phone', 'email', 'is_active', 'note', 'edited_by', 'updated_at'],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/consi_bom_master', authed, makeCrudRouter(db, 'consi_bom_master', {
    pk: 'id',
    fields: ['parent_code', 'parent_name', 'child_code', 'child_name', 'child_unit', 'ratio', 'note',
      'is_confirmed', 'confirmed_by', 'confirmed_at', 'updated_at'],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/ai/corporate-grouping', authed, requireRole(...MASTER_DATA_ROLES), require('./routes/aiGrouping')(db));

  // FIXED (2026-08-05, security review — reapplied same day after a revert): these 6 app-owned
  // operational tables had no `writeRoles` at all, so `authed` alone (any logged-in bearer token,
  // including the leaked read-only WMSAPI service account) could POST/PATCH/DELETE freely. GET
  // (read) is untouched by this — this does NOT affect anyone viewing stock/forecasts/etc., only
  // who can create/edit/delete them. Restricted writes to MASTER_DATA_ROLES, same convention already
  // used by customer_profiles/salesmen_profiles/consi_bom_master/sku_settings above.
  app.use('/api/forecasts', authed, makeCrudRouter(db, 'forecasts', {
    pk: 'id',
    idPrefix: 'FC',
    fields: ['id', 'created_by', 'slm_id', 'sku', 'cust_code', 'qty', 'deliv_date', 'note',
      'is_approved', 'approved_by', 'approved_at', 'edited_by'],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/po_plans', authed, makeCrudRouter(db, 'po_plans', {
    pk: 'id',
    idPrefix: 'PO-',
    fields: ['id', 'sku', 'qty', 'deliv_date', 'customer', 'cust_code', 'branch', 'status',
      'so_ref', 'note', 'version', 'created_by', 'edited_by'],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/reservations', authed, makeCrudRouter(db, 'reservations', {
    pk: 'id',
    idPrefix: 'RES',
    fields: ['id', 'sku', 'qty_requested', 'qty_approved', 'cust_code', 'cust_name', 'need_date',
      'status', 'requested_by', 'approved_by', 'approved_at', 'note', 'ref_forecast_id', 'ref_po_id'],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/bookings', authed, makeCrudRouter(db, 'bookings', {
    pk: 'id',
    idPrefix: 'BK',
    fields: ['id', 'type', 'sku', 'sku_name', 'qty', 'cust_name', 'cust_code', 'receive_date',
      'stock_status', 'status', 'created_by', 'updated_by'],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/prod_orders', authed, makeCrudRouter(db, 'prod_orders', {
    pk: 'id',
    idPrefix: 'PRD',
    fields: ['id', 'sku', 'sku_name', 'qty', 'plan_date', 'receive_date', 'line', 'status', 'edited_by', 'edited_at'],
    touch: [],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/sku_settings', authed, makeCrudRouter(db, 'sku_settings', {
    pk: 'sku',
    fields: ['sku', 'min_stock', 'shelf_life', 'moq', 'lead_time', 'note', 'updated_by', 'updated_at'],
    writeRoles: MASTER_DATA_ROLES,
  }));

  app.use('/api/stock_lots', authed, makeCrudRouter(db, 'stock_lots', {
    pk: 'id',
    fields: ['sku', 'warehouse', 'lot_no', 'qty', 'exp_date', 'in_date', 'note'],
    touch: [],
    writeRoles: MASTER_DATA_ROLES,
  }));

  // "รับเข้าจริง" ของหน้าเปรียบเทียบผลิต (2026-09) — เดิม local-only, ย้ายขึ้น server แล้ว
  app.use('/api/stock_in_actual', authed, makeCrudRouter(db, 'stock_in_actual', {
    pk: 'id',
    fields: ['date', 'sku', 'qty', 'note', 'imported_by'],
    touch: [],
    orderBy: 'date',
    writeRoles: MASTER_DATA_ROLES,
  }));

  // ของตัวอย่าง (2026-09) — เดิม local-only, ย้ายขึ้น server แล้ว
  app.use('/api/sample_requests', authed, makeCrudRouter(db, 'sample_requests', {
    pk: 'id',
    idPrefix: 'SR',
    fields: ['id', 'cust_code', 'cust_name', 'contact', 'phone', 'purpose', 'delivery_date', 'address', 'note',
      'items', 'test_result', 'status', 'by', 'by_name', 'date', 'ts',
      'approved_by', 'approved_at', 'rejected_by', 'rejected_at', 'reject_reason',
      'prep_by', 'prep_at', 'disp_by', 'disp_at', 'recv_by', 'recv_at', 'submitted_at', 'updated_by',
      // สินค้าเดิม/สินค้าใหม่ + ขั้น R&D (2026-10-05) · doc_no จงใจไม่อยู่ในรายการ — ออกโดย routes/sampleRequests.js เท่านั้น
      'req_type', 'new_info', 'rd_accepted_by', 'rd_accepted_at', 'rd_done_by', 'rd_done_at', 'rd_note'],
    jsonFields: ['items', 'test_result', 'new_info'],
    orderBy: 'ts',
    writeRoles: SAMPLE_REQUEST_ROLES,
  }));
  app.use('/api/sample_request_actions', authed, require('./routes/sampleRequests')(db, SAMPLE_REQUEST_ROLES));
  app.use('/api/sample_request_attachments', require('./routes/sampleRequestAttachments')(db, SAMPLE_REQUEST_ROLES));
  // ประวัติเบิกสินค้าตัวอย่าง/ชิม/แถม จาก Express (2026-11-05) — routes/sampleIssues.js
  app.use('/api/sample_issues', authed, require('./routes/sampleIssues')(db));

  // Workflow อนุมัติแบบ multi-level ใช้ร่วมกันหลาย entity (2026-09) — ดู db/schema.sql
  app.use('/api/approval_workflow_templates', authed, require('./middleware/validateWorkflow')(db), makeCrudRouter(db, 'approval_workflow_templates', {
    pk: 'entity_type',
    fields: ['entity_type', 'levels_json', 'updated_by'],
    jsonFields: ['levels_json'],
    writeRoles: APPROVAL_WORKFLOW_ROLES,
  }));

  // ข้อมูลลูกค้า (2026-09) — เดิม local-only, ย้ายขึ้น server แล้ว ไฟล์แนบจริงแยกไป custreg_attachments
  app.use('/api/custreg_subs', authed, makeCrudRouter(db, 'custreg_subs', {
    pk: 'id',
    idPrefix: 'CR',
    fields: ['id', 'doc_no', 'shop', 'sales', 'sales_uid', 'created_by_uid', 'owner_sales_uid', 'owner_sales_name',
      'request_type', 'existing_cust', 'drive_link', 'external_emails', 'tax_addr', 'tax_zip', 'phone', 'taxid',
      'crdays', 'price', 'date', 'note', 'final_note', 'levels_json', 'current_level', 'approvers_json',
      'status', 'custcode', 'ts', 'billing_json'],
    jsonFields: ['levels_json', 'approvers_json', 'billing_json'],
    orderBy: 'ts',
    writeRoles: CUSTREG_ROLES,
  }));
  app.use('/api/custreg_attachments', require('./routes/custregAttachments')(db, CUSTREG_ROLES));

  // FIXED (2026-08-05, security review): was writable via the public API by any authenticated user
  // (including a leaked read-only credential) — DELETE/PATCH here let anyone erase or forge their
  // own audit trail. Internal audit writes (auditLogin() in routes/auth.js, etc.) always go via a
  // direct db.prepare(INSERT) call, never through this router, so making the HTTP API read-only
  // doesn't break logging. GET (viewing the log) is unaffected.
  const auditLogRouter = makeCrudRouter(db, 'audit_log', {
    pk: 'id',
    fields: ['uid', 'role', 'action', 'target', 'detail', 'ip_addr'],
    jsonFields: ['detail'],
    touch: [],
    orderBy: 'ts DESC',
    readOnly: true,
  });
  // ADDED (2026-09) — the client's audit(action, target, detail) helper (index.html) has been calling
  // SB.audit() -> POST /api/audit_log this whole time, silently 404ing since the mount above never
  // registered a POST route (readOnly:true). Every audit(...) call anywhere in the app has therefore
  // been a no-op. Needed now for the promo-draft redesign's per-document "ประวัติการแก้ไข" trail — but
  // this must NOT just flip readOnly off, since the client's own payload carries a `uid` it thinks is
  // the actor (CURRENT_USER.uid) — trusting that would let anyone forge another user's entry in their
  // own audit trail. So this is a narrow, hand-written INSERT-only addition to the SAME router object,
  // deriving uid/role from the authenticated session (req.user, set by `authed` above) and ignoring
  // whatever the client body claims. Still no PATCH/DELETE — an audit trail must not be editable or
  // erasable by the user who wrote it.
  auditLogRouter.post('/', (req, res) => {
    const { action, target, detail } = req.body || {};
    if (!action) return res.status(400).json({ error: 'action is required' });
    db.prepare('INSERT INTO audit_log (uid, role, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      req.user.uid, req.user.role || null,
      String(action), target != null ? String(target) : null, detail !== undefined ? JSON.stringify(detail) : null
    );
    res.status(201).json({ ok: true });
  });
  app.use('/api/audit_log', authed, auditLogRouter);

  // ── read-only SQL views (see db/schema.sql) — all 9 views index.html calls are now mounted, so the
  //    old try/catch "view unavailable, fall back to base table" paths in SB.getSalesHistory() etc.
  //    should no longer trigger in normal operation. ──
  app.use('/api/v_stock_planning', authed, makeCrudRouter(db, 'v_stock_planning', {
    pk: 'code',
    fields: ['code', 'name', 'group_name', 'lead_time', 'stock_qty', 'min_stock', 'effective_lt', 'avg3_monthly', 'days_remaining'],
    readOnly: true,
  }));

  app.use('/api/v_stock_by_warehouse', authed, makeCrudRouter(db, 'v_stock_by_warehouse', {
    pk: 'sku',
    fields: ['sku', 'sku_name', 'warehouse', 'warehouse_name', 'qty', 'unit', 'last_updated'],
    readOnly: true,
  }));

  app.use('/api/warehouses', authed, makeCrudRouter(db, 'warehouses', {
    pk: 'code',
    fields: ['code', 'name', 'description'],
    readOnly: true,
  }));

  app.use('/api/v_reservation_status', authed, makeCrudRouter(db, 'v_reservation_status', {
    pk: 'id',
    fields: ['id', 'sku', 'sku_name', 'qty_requested', 'qty_approved', 'cust_code', 'cust_name',
      'need_date', 'status', 'requested_by', 'approved_by', 'stock_available', 'stock_status', 'created_at'],
    readOnly: true,
  }));

  app.use('/api/v_sc_sales_customer_codes', authed, makeCrudRouter(db, 'v_sc_sales_customer_codes', {
    pk: 'cust_code',
    fields: ['cust_code'],
    readOnly: true,
  }));

  // Individual tax-invoice headers (added 2026-08-06) — see db/schema.sql's `invoices` table comment.
  // Powers tgm-wms's "จ่ายสินค้า by ใบกำกับภาษี" dispatch flow: filter by so_num=is.null to find
  // invoices with no linked SO (need manual-entry dispatch) vs so_num=not.is.null (link to the
  // existing SO-based pick flow instead). Read-only, same reasoning as /api/products above — this
  // mirrors Express every 5 minutes, a write here would just be reverted by the next sync cycle.
  app.use('/api/invoices', authed, makeCrudRouter(db, 'invoices', {
    pk: 'doc_num',
    // route_code/route_name added 2026-09-16 for tgm-wms's "สายรถ" delivery-route billing feature —
    // see importFromExpress.js's ROUTE_TABTYP comment for where these come from.
    fields: ['doc_num', 'doc_date', 'cust_code', 'slm_code', 'so_num', 'total', 'rectyp', 'route_code', 'route_name', 'ship_to_code', 'ship_to_address', 'remark', 'updated_at'],
    orderBy: 'doc_date',
    readOnly: true,
    // remark ของบิล OL มีชื่อ/เบอร์/ที่อยู่ผู้รับ (2026-10-28, security review) — กรองตามสิทธิ์ลูกค้าเหมือน /api/invoice_detail/lines
    // (ผู้ใช้ tgm-wms / ฝ่ายคลัง ไม่ใช่ฝ่ายขาย = ไม่ถูกจำกัด เห็นทั้งหมดเหมือนเดิม)
    scope: custScope('cust_code'),
  }));

  // ค้นหาใบโปรทุกช่วงวันที่ (2026-10-02): หน้า "ใบโปร" โหลดตามช่วงวันที่สร้างเอกสาร — ค้นไม่เจอเพราะใบอยู่นอกช่วง
  // (เช่น LT-0149 สร้าง 1 ก.ย. แต่ค่าเริ่มต้นคือเดือนปัจจุบัน) → คืนช่วง create_date ของใบที่ตรง ให้ client ขยายช่วงแล้วโหลดใหม่
  // ?field=ref|doc|cust|sku&q=
  app.get('/api/promo_docs_find', authed, (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q.length < 2) return res.status(400).json({ error: 'q (อย่างน้อย 2 ตัวอักษร) is required' });
    const cols = { ref: ['doc_ref'], doc: ['sonum'], cust: ['cust_code', 'cust_name'], sku: ['sku', 'sku_name'] }[String(req.query.field || 'ref')] || ['doc_ref'];
    const like = '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%';
    const where = cols.map(c => `lower(coalesce(${c}, '')) LIKE ? ESCAPE '\\'`).join(' OR ');
    const sc = cs.custSql(scopeOf(req), 'cust_code');
    const w2 = sc ? `(${where}) AND ${sc.sql}` : where, p2 = [...cols.map(() => like), ...(sc ? sc.params : [])];
    const row = db.prepare(`SELECT MIN(create_date) AS min_create, MAX(create_date) AS max_create, COUNT(*) AS lines, COUNT(DISTINCT sonum) AS docs FROM promo_docs WHERE ${w2}`).get(...p2);
    const samples = db.prepare(`SELECT DISTINCT ${cols[0]} AS v FROM promo_docs WHERE ${w2} LIMIT 5`).all(...p2).map(r => r.v);
    res.json({ ...row, samples });
  });
  app.use('/api/promo_docs', authed, makeCrudRouter(db, 'promo_docs', {
    pk: 'sonum',
    fields: ['company', 'sonum', 'seqnum', 'cust_code', 'cust_name', 'sku', 'sku_name', 'unit_price', 'start_date', 'due_date', 'docstat', 'create_date', 'doc_ref', 'updated_at'],
    orderBy: 'start_date',
    readOnly: true,
    scope: custScope('cust_code'),
  }));

  // "ใบเคาะราคา" v2 (2026-09-11) — header/lines split (ดู server/db/schema.sql's comment บน
  // promo_draft_headers สำหรับเหตุผลเต็ม) แทนที่ promo_drafts เดี่ยวๆ เดิม 3 mount:
  //   promo_draft_headers — เอกสารระดับหัว (doc_no/routing state/checkbox พิเศษ/ค่าใช้จ่ายอื่นๆ) — เขียน
  //     เอง (ไม่ใช่ makeCrudRouter) เพราะต้องออก doc_no แบบอะตอมมิก + derive created_by จาก session เท่านั้น
  //   promo_drafts — เหลือแค่ฟิลด์ราย SKU/สาขา (บรรทัดสินค้า) อ้าง draft_no กลับไปที่ header
  //   promo_draft_attachments — ไฟล์แนบ (BLOB, คัดลอกโครง custreg_attachments)
  app.use('/api/promo_draft_headers', require('./routes/promoDraftHeaders')(db, PROMO_DRAFT_ROLES));
  // Inbox แจ้งเตือน (2026-10-12) — กระดิ่งมุมขวาบน · ดู routes/inbox.js
  app.use('/api/inbox', authed, require('./routes/inbox')(db));
  // ราคากลางฐาน A–G (2026-10-07, ใบเสนอราคา รอบ 1) — ฝ่ายขายทุกระดับดูได้ (ใช้ออกใบเสนอราคา) แต่นำเข้า/แก้ได้
  // เฉพาะ admin/ผู้จัดการฝ่ายขาย ตามแผนที่ผู้ใช้อนุมัติ
  app.use('/api/price_tiers', require('./routes/priceTiers')(db, [...PROMO_DRAFT_ROLES, 'manager'], ['superadmin', 'admin', 'sales_manager']));
  // ใบเสนอราคา (2026-10-08, รอบ 2) — ฝ่ายขายทุกระดับสร้างได้ · Sales เห็นเฉพาะของตัวเอง ผู้จัดการเห็นทั้งหมด
  app.use('/api/quotation_headers', require('./routes/quotationHeaders')(db, [...PROMO_DRAFT_ROLES, 'manager']));
  // ใบเคาะราคา การตลาด (ออนไลน์) 2026-11-23 — สิทธิ์ตรวจในตัว route (ผู้สร้าง / ผู้อนุมัติตามขั้น / แอดมิน)
  app.use('/api/mkt_promo_docs', require('./routes/mktPromoDocs')(db));
  // พัฒนาสินค้าใหม่ (NPD) 2026-11-25 — แยกจากของตัวอย่าง · สิทธิ์ตรวจในตัว route (ผู้ขอ / หัวหน้าที่เลือก / ผู้รับผิดชอบใน npd_settings / แอดมิน)
  app.use('/api/npd_projects', require('./routes/npdProjects')(db));
  // ทุนสินค้า + ราคาหมูหน้าฟาร์ม + เกณฑ์พิจารณาโปร (2026-10-22) — ทุนผลิตเป็นข้อมูลอ่อนไหว: ผู้ใช้สั่ง 2026-10-27 ให้เห็นเฉพาะ admin/superadmin
  const PROMO_COST_ROLES = ['superadmin', 'admin'];
  app.use('/api/promo_costs', require('./routes/promoCosts')(db, PROMO_COST_ROLES, PROMO_COST_ROLES, PROMO_COST_ROLES));
  app.use('/api/promo_eval', require('./routes/promoEval')(db, PROMO_COST_ROLES));
  // ทุน 3 ช่องจากไฟล์ Master SKU (2026-11-16) — นำเข้า/ดูตารางทุนใช้สิทธิ์เดียวกับหน้าทุนเดิม · การเห็นกำไรบนหน้ายอดขายใช้ can_see_cost แยกต่างหาก
  app.use('/api/cost_rounds', require('./routes/costRounds')(db, PROMO_COST_ROLES));
  app.use('/api/promo_draft_attachments', require('./routes/promoDraftAttachments')(db, PROMO_DRAFT_ROLES));

  // Comment ต่อแถวสินค้า (ต่อ SKU ต่อเอกสาร, 2026-09-11) — mount แบบเดียวกับ audit_log (readOnly:true
  // จาก makeCrudRouter แล้วต่อ POST เองทีหลัง): uid ต้อง derive จาก session เท่านั้น ห้ามเชื่อค่าที่ client
  // ส่งมา (คนละเหตุผลกับ draft_no/doc_no ของ header ข้างบน แต่หลักการเดียวกัน — กัน forge ตัวตนผู้เขียน
  // comment) ไม่มี PATCH/DELETE เหมือน audit_log (comment ที่เขียนแล้วไม่ควรแก้/ลบทีหลัง)
  const promoDraftLineCommentsRouter = makeCrudRouter(db, 'promo_draft_line_comments', {
    pk: 'id',
    fields: ['draft_no', 'sku', 'anchor', 'uid', 'text'],
    touch: [],
    orderBy: 'created_at',
    readOnly: true,
  });
  // FIXED (2026-09-13, /code-review): this POST had no requireRole check at all — any authenticated
  // user of any role, including one with no access to promo drafts whatsoever, could write a comment
  // onto any draft_no/sku. Every sibling promo-draft mount (headers/attachments/lines) already gates
  // writes to PROMO_DRAFT_ROLES; this one must too.
  // (2026-09-24) นอกจาก role ฝ่ายขาย ผู้จัดทำและผู้อนุมัติทุกขั้นของเอกสารนั้นคอมเมนต์ได้ด้วย (ผู้อนุมัติต่างแผนก)
  // รับได้ทั้งคอมเมนต์รายบรรทัด (sku) และคอมเมนต์ลอยปักตำแหน่ง (anchor)
  const isDraftParticipant = (draftNo, uid) => {
    const h = db.prepare('SELECT created_by, levels_json, approval_history_json FROM promo_draft_headers WHERE draft_no = ?').get(draftNo);
    if (!h) return false;
    if (h.created_by === uid) return true;
    const levels = [h.levels_json, h.approval_history_json].flatMap(v => { try { return JSON.parse(v || '[]'); } catch { return []; } });
    return levels.some(lv => (lv.approvers || []).some(a => a.uid === uid));
  };
  promoDraftLineCommentsRouter.post('/', (req, res) => {
    const { draft_no, sku, anchor, text } = req.body || {};
    if (!draft_no || (!sku && !anchor) || !String(text || '').trim()) return res.status(400).json({ error: 'draft_no, sku หรือ anchor และ text จำเป็น' });
    if (!PROMO_DRAFT_ROLES.includes(req.user.role) && !isDraftParticipant(String(draft_no), req.user.uid)) return res.status(403).json({ error: 'ไม่มีสิทธิ์คอมเมนต์เอกสารนี้' });
    const info = db.prepare('INSERT INTO promo_draft_line_comments (draft_no, sku, anchor, uid, text) VALUES (?, ?, ?, ?, ?)')
      .run(String(draft_no), anchor ? '' : String(sku), anchor ? String(anchor).slice(0, 300) : null, req.user.uid, String(text).slice(0, 2000));
    const saved = db.prepare('SELECT * FROM promo_draft_line_comments WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json(saved);
  });
  app.use('/api/promo_draft_line_comments', authed, promoDraftLineCommentsRouter);

  // ลายเซ็นประจำตัว (2026-09-23, แบบ e-memo) — อ่านได้ทุกคนที่ login (ใช้แสดงในเอกสาร), เขียน/ลบได้เฉพาะ
  // ของตัวเอง (uid มาจาก session เสมอ ไม่เชื่อค่าจาก client) รับเฉพาะ PNG/JPEG data URL ไม่เกิน 300KB
  const SIGNATURE_MAX_CHARS = 300 * 1024;
  const signaturesRouter = express.Router();
  signaturesRouter.get('/', (req, res) => {
    const uids = String(req.query.uids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 200);
    if (!uids.length) return res.json([]);
    const rows = db.prepare(`SELECT uid, image, updated_at FROM user_signatures WHERE uid IN (${uids.map(() => '?').join(',')})`).all(...uids);
    res.json(rows);
  });
  signaturesRouter.put('/me', (req, res) => {
    const image = String(req.body?.image || '');
    if (!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(image)) return res.status(400).json({ error: 'ลายเซ็นต้องเป็นรูป PNG/JPEG' });
    if (image.length > SIGNATURE_MAX_CHARS) return res.status(400).json({ error: 'รูปลายเซ็นใหญ่เกินไป' });
    db.prepare(`INSERT INTO user_signatures (uid, image, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(uid) DO UPDATE SET image = excluded.image, updated_at = excluded.updated_at`).run(req.user.uid, image);
    res.json(db.prepare('SELECT uid, image, updated_at FROM user_signatures WHERE uid = ?').get(req.user.uid));
  });
  signaturesRouter.delete('/me', (req, res) => {
    db.prepare('DELETE FROM user_signatures WHERE uid = ?').run(req.user.uid);
    res.status(204).end();
  });
  app.use('/api/user_signatures', authed, signaturesRouter);
  // อนุมัติใบเคาะราคาผ่านลิงก์ในอีเมล — ไม่ต้อง login (ใช้ token ส่วนตัว) ดู routes/promoEmailApprove.js
  app.use('/api/promo_approve', require('./routes/promoEmailApprove')(db));

  // (2026-10-12) ผู้ที่ถูกจำกัดสิทธิ์บันทึกบรรทัดใบเคาะได้เฉพาะสาขาที่มองเห็น (lib/customerScope.js) — กันยิง API ตรง
  // สาขาที่อยู่ในใบนั้นอยู่แล้ว (เช่น ผู้ร่วมแก้เอกสารที่มีสาขาของคนอื่น) บันทึกซ้ำได้ตามเดิม
  const promoDraftCustGuard = (req, res, next) => {
    if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) return next();
    // ใบเคาะที่บรรทัดจะถูกเขียน/ลบ (2026-10-12, security review): ต้องเป็นเจ้าของ/เลขาที่ดูแล/admin (lib/promoRoles.canManageDraft)
    // และเพิ่ม/แก้ได้เฉพาะใบที่ยังแก้ไขได้ (ร่าง / ไม่อนุมัติ) — เดิมเช็คแค่รหัสสาขา ทำให้เพิ่มบรรทัดเข้าใบของคนอื่น/ใบที่อนุมัติแล้วได้
    {
      const roles = require('./lib/promoRoles');
      let nos;
      if (req.method === 'POST') nos = [...new Set((Array.isArray(req.body) ? req.body : [req.body || {}]).map(r => r && r.draft_no).filter(Boolean).map(String))];
      else {
        const { buildWhere } = require('./lib/pgQuery');
        const { where, params } = buildWhere(req.query, ['id', 'draft_no', 'cust_code', 'sku']);
        if (!where) return res.status(400).json({ error: 'ต้องระบุบรรทัดที่จะแก้ไข/ลบ' });
        nos = db.prepare(`SELECT DISTINCT draft_no FROM promo_drafts ${where}`).all(...params).map(r => r.draft_no);
        if (req.method === 'PATCH' && req.body && req.body.draft_no !== undefined) nos.push(String(req.body.draft_no));
      }
      if (req.method === 'POST' && (Array.isArray(req.body) ? req.body : [req.body || {}]).some(r => r && !r.draft_no)) return res.status(400).json({ error: 'บรรทัดใบเคาะต้องระบุ draft_no' });
      for (const no of new Set(nos)) {
        const h = db.prepare('SELECT draft_no, status, created_by, created_by_actual FROM promo_draft_headers WHERE draft_no = ?').get(no);
        if (!h) return res.status(404).json({ error: `ไม่พบใบเคาะ ${no}` });
        if (!roles.canManageDraft(db, h, req.user)) return res.status(403).json({ error: 'แก้รายการได้เฉพาะเจ้าของเอกสาร เลขาของแผนก หรือ admin' });
        if (req.method !== 'DELETE' && !['draft', 'rejected'].includes(h.status)) return res.status(400).json({ error: 'เอกสารนี้ส่งอนุมัติแล้ว — เรียกกลับเป็นร่างก่อนจึงแก้รายการได้' });
      }
    }
    // ใบเคาะ 1 ใบ = ห้างเดียว (2026-10-12) — รวมบรรทัดที่มีอยู่แล้วของใบเดียวกัน (client ส่งเป็นหลายก้อน)
    try {
      const byDraft = new Map();
      for (const r of (Array.isArray(req.body) ? req.body : [req.body || {}])) {
        if (!r || !r.draft_no || r.cust_code === undefined) continue;
        const k = String(r.draft_no);
        if (!byDraft.has(k)) byDraft.set(k, db.prepare('SELECT DISTINCT cust_code FROM promo_drafts WHERE draft_no = ?').all(k).map(x => x.cust_code));
        byDraft.get(k).push(String(r.cust_code));
      }
      for (const codes of byDraft.values()) require('./lib/promoNumber').assertSingleChain(db, codes);
    } catch (e) { return res.status(400).json({ error: e.message }); }
    const scope = scopeOf(req);
    if (!scope || scope.all) return next();
    const rows = (Array.isArray(req.body) ? req.body : [req.body || {}]).filter(r => r && r.cust_code !== undefined);
    const existing = db.prepare('SELECT 1 FROM promo_drafts WHERE draft_no = ? AND cust_code = ? LIMIT 1');
    const bad = [...new Set(rows.filter(r => !cs.canSeeCust(scope, String(r.cust_code)) && !(r.draft_no && existing.get(String(r.draft_no), String(r.cust_code))))
      .map(r => String(r.cust_code)))];
    if (bad.length) return res.status(403).json({ error: `ไม่มีสิทธิ์ทำเอกสารให้สาขา: ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? ` และอีก ${bad.length - 10} สาขา` : ''}` });
    next();
  };
  app.use('/api/promo_drafts', authed, promoDraftCustGuard, makeCrudRouter(db, 'promo_drafts', {
    pk: 'id',
    idPrefix: 'PMD',
    // weight/gp_pct_promo/cost_price_promo added 2026-09-16 — the "ราคาปกติ"/"ราคาโปรโมชั่น" columns
    // each got their own 3-part breakdown (ราคาขาย/GP%/ราคาทุนสุทธิ); gp_pct/cost_price now specifically
    // mean the ราคาปกติ side, these two new columns are the same breakdown for ราคาโปร (unit_price).
    // is_sub_item added 2026-09-16 (ข้อ 4.4) — flag ว่าบรรทัดนี้เป็นรายการย่อย (1.1/1.2) ใต้บรรทัดรหัส 9 ก่อนหน้า
    fields: ['id', 'draft_no', 'corporate', 'cust_code', 'cust_name', 'sku', 'sku_name', 'equipment_set', 'weight',
      'normal_price', 'unit_price', 'discount_pct', 'gp_pct', 'cost_price', 'gp_pct_promo', 'cost_price_promo',
      'estimated_qty', 'start_date', 'due_date', 'is_sub_item', 'bill_disc_pct', 'bill_disc_pct_promo', 'compensate'],
    orderBy: 'created_at',
    writeRoles: PROMO_DRAFT_ROLES,
    // บรรทัดของใบเคาะที่มองเห็นเท่านั้น (ส่งทั้งใบเสมอ ไม่ตัดบางสาขา) — ดู customerScope.visibleDraftNos
    scope: req => { const nos = cs.visibleDraftNos(db, scopeOf(req), req.user.uid, req.user); return nos ? { sql: 'draft_no IN (SELECT value FROM json_each(?))', params: [JSON.stringify(nos)] } : null; },
  }));

  app.use('/api/v_sc_dashboard_sales_monthly', authed, makeCrudRouter(db, 'v_sc_dashboard_sales_monthly', {
    pk: 'prod_code',
    fields: ['ym', 'company', 'prod_code', 'prod_name', 'prod_group', 'qty', 'amount', 'invoice_count'],
    readOnly: true,
    // ยอดรวมทั้งบริษัท ไม่มีมิติ Sales/ลูกค้า (2026-10-28, security review) — ผู้ที่ถูกจำกัดได้ว่าง
    // หน้าเว็บ fallback ไปอ่าน v_sales_history_company / sales_history ที่กรองตามรหัส Sales เอง
    scope: req => (scopeOf(req).all ? null : { sql: '0', params: [] }),
  }));

  app.use('/api/v_sales_history_company', authed, makeCrudRouter(db, 'v_sales_history_company', {
    pk: 'sku',
    fields: ['slm_id', 'sku', 'ym', 'qty', 'amount', 'company', 'product_name', 'group_name', 'plant'],
    readOnly: true,
    scope: slmScope('slm_id'),
  }));

  // Real invoiced revenue (Express's AR ledger, ARTRN.DBF) — see db/schema.sql's invoice_sales_monthly
  // comment. No SKU/product dimension exists on this table, only company+month+customer.
  app.use('/api/invoice_sales_monthly', authed, makeCrudRouter(db, 'invoice_sales_monthly', {
    pk: 'cust_code',
    fields: ['company', 'ym', 'cust_code', 'slm_code', 'amount', 'invoice_count', 'cn_count', 'cn_amount', 'vat_amount', 'gross_amount', 'cn_vat'],
    readOnly: true,
    scope: salesScope({ cust: 'cust_code', slm: 'slm_code', blankToOwner: true, company: 'company' }),
  }));

  // ยอดรวมตามช่วงวันที่ (2026-10-14, ผู้ใช้ขอเทียบจำนวนวันเท่ากัน เช่น 1–14 ต.ค. กับ 1–14 ก.ย.) — จาก invoice_sales_daily
  // GET ?from=YYYY-MM-DD&to=YYYY-MM-DD&companies=TSS,BP-TGM&slm=101,207 → { amount, invoice_count } · กรองตามสิทธิ์
  app.get('/api/invoice_sales_daily_sum', authed, (req, res) => {
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) return res.status(400).json({ error: 'from/to ต้องเป็น YYYY-MM-DD และ from ≤ to' });
    const csv = v => [...new Set(String(v || '').split(',').map(x => x.trim()).filter(Boolean))].slice(0, 50);
    const cos = csv(req.query.companies), slms = csv(req.query.slm);
    const where = ['d >= ?', 'd <= ?'], params = [from, to];
    if (cos.length) { where.push(`company IN (${cos.map(() => '?').join(',')})`); params.push(...cos); }
    // รหัส Sales ที่เลือก = เจ้าของยอด รวมใบไม่มีรหัส Sales ของลูกค้าที่ผูกกับรหัสนั้น (กติกาเดียวกับ Sales Overview, 2026-10-20)
    if (slms.length) { const x = cs.slmListSql(slms, { company: 'company' }); where.push(x.sql); params.push(...x.params); }
    const sc = ns.withExclude(db, cs.factSql(scopeOf(req), { cust: 'cust_code', slm: 'slm_code', blankToOwner: true, company: 'company' }));
    where.push(sc.sql); params.push(...sc.params);
    const r = db.prepare(`SELECT SUM(amount) AS amount, SUM(invoice_count) AS invoice_count FROM invoice_sales_daily WHERE ${where.join(' AND ')}`).get(...params);
    res.json({ from, to, amount: Number(r?.amount) || 0, invoice_count: Number(r?.invoice_count) || 0 });
  });

  // ยอดใบกำกับรายลูกค้า×Sales ตามช่วงวันที่ (2026-10-14, ผู้ใช้แจ้ง Sales Overview โหมด "กำหนดเอง" ยอดไม่ตรง — เดิมโหมดนี้ใช้ยอดออเดอร์
  // รายเดือน + น้ำหนักกระจายลูกค้าแบบเก่า) — รูปเดียวกับแถว invoice_sales_monthly ที่รวมทั้งช่วงแล้ว ให้หน้าเว็บใช้ฟังก์ชันเดิมต่อได้
  // GET ?from=YYYY-MM-DD&to=YYYY-MM-DD&company=TSS → [{ cust_code, slm_code, amount, invoice_count }] · กรองตามสิทธิ์ + ตัดลูกค้าไม่นับยอดขาย
  // ตารางรายวันไม่มี CN/VAT แยก (amount = สุทธิหลังหัก CN แล้ว เหมือนรายเดือน)
  app.get('/api/invoice_sales_daily_rows', authed, (req, res) => {
    const from = String(req.query.from || ''), to = String(req.query.to || ''), company = String(req.query.company || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) return res.status(400).json({ error: 'from/to ต้องเป็น YYYY-MM-DD และ from ≤ to' });
    if (!company) return res.status(400).json({ error: 'company is required' });
    const sc = ns.withExclude(db, cs.factSql(scopeOf(req), { cust: 'cust_code', slm: 'slm_code', blankToOwner: true, company: 'company' }));
    const rows = db.prepare(`SELECT cust_code, slm_code, SUM(amount) AS amount, SUM(invoice_count) AS invoice_count FROM invoice_sales_daily
      WHERE company = ? AND d >= ? AND d <= ? AND ${sc.sql} GROUP BY cust_code, slm_code`).all(company, from, to, ...sc.params);
    res.json(rows.map(r => ({ cust_code: r.cust_code, slm_code: r.slm_code, amount: Number(r.amount) || 0, invoice_count: Number(r.invoice_count) || 0 })));
  });

  // แคชตาม version ข้อมูล (2026-10-09 — วัดจริง 2–4.6 วิ/ครั้ง) ดู lib/responseCache.js
  app.get('/api/dashboard_sales_summary', authed, cacheJson(db), (req, res) => {
    const startYm = String(req.query.startYm || '').slice(0, 7);
    const endYm = String(req.query.endYm || '').slice(0, 7);
    const slmId = String(req.query.slmId || '').trim();
    if (!/^\d{4}-\d{2}$/.test(startYm) || !/^\d{4}-\d{2}$/.test(endYm)) {
      return res.status(400).json({ error: 'startYm and endYm are required in YYYY-MM format' });
    }

    // Keep this endpoint cheap enough for the Dashboard's first screen. The previous implementation
    // selected every monthly customer/product row into Node and then reduced it in JavaScript. On the
    // live DB that meant hundreds of thousands of rows per page-open and could block the single SQLite
    // connection long enough for the browser to show "page unresponsive". Aggregate in SQLite instead;
    // only the final company totals and Top 10 lists cross the process boundary. Archive branch tables
    // are intentionally excluded here; this Dashboard endpoint is for the current operating year.
    const where = ['ym >= ?', 'ym <= ?'];
    const params = [startYm, endYm];
    // สิทธิ์ (2026-10-06): ผู้ที่ถูกจำกัด — เลือก Sales มา = ตัดให้เหลือเฉพาะรหัสที่ดูได้ · ไม่เลือก = รหัสที่ดูได้ + ลูกค้าเจ้า MT
    const scope = scopeOf(req);
    let reqCodes = slmId ? [...new Set(slmId.split(',').map(s => s.trim()).filter(Boolean))] : [];
    if (!scope.all && reqCodes.length) reqCodes = reqCodes.filter(c => scope.slmCodes.includes(c));
    if (slmId || (!scope.all && reqCodes.length)) {
      // ผู้ใช้หนึ่งคนผูกได้หลายรหัส Express (sc_users.slm_codes) — client ส่งมาเป็น "101,110-1"
      where.push(reqCodes.length ? `slm_owner IN (${reqCodes.map(() => '?').join(',')})` : '0');
      params.push(...reqCodes);
    } else if (!scope.all) {
      const fs2 = cs.factSql(scope, { cust: 'cust_code', slm: 'slm_owner' });
      where.push(fs2.sql);
      params.push(...fs2.params);
    }
    // ไม่มีตัวกรอง Sales/สิทธิ์ = อ่านเกือบทั้งตาราง (ช่วง 2 ปี ≈ 70% ของ 4.3 แสนแถว) → สแกนตารางตรงๆ เร็วกว่าเดินผ่าน
    // idx_sales_ov_ym แล้วกระโดดอ่านแถวทีละแถว (วัดบน DB จริง 2026-12-03: 2.5 วิ → 0.6 วิ ต่อ query) · ถูกจำกัด = ใช้ index ตามเดิม
    const wholeTable = where.length === 2;
    { const ex = ns.excludeSql(db, 'cust_code'); where.push(ex.sql); params.push(...ex.params); }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const archiveListSql = `'TSS-67','TSS-68','TSSN-67','TSSN-68','CONSI-67'`;
    const canonicalCompanySql = `
      CASE
        WHEN UPPER(TRIM(company)) IN ('TSS-67','TSS-68') THEN 'TSS'
        WHEN UPPER(TRIM(company)) IN ('TSSN-67','TSSN-68') THEN 'TSSNV'
        WHEN UPPER(TRIM(company)) = 'CONSI-67' THEN 'CONSI'
        WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'TGM%' THEN 'TGM'
        WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'CONSI%' THEN 'CONSI'
        WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) IN ('TSSNV')
          OR UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'TSSN%'
          OR UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE '%NV%' THEN 'TSSNV'
        WHEN UPPER(REPLACE(REPLACE(TRIM(company),'-',''),'_','')) LIKE 'TSS%' THEN 'TSS'
        ELSE COALESCE(NULLIF(UPPER(TRIM(company)),''),'TSS')
      END
    `;
    const baseCte = `
      WITH src AS (
        SELECT *, UPPER(TRIM(company)) AS raw_company, ${canonicalCompanySql} AS company_key
        FROM v_sales_overview_sales_monthly${wholeTable ? ' NOT INDEXED' : ''}
        ${whereSql}
      ), filtered AS (
        SELECT *
        FROM src
        WHERE raw_company NOT IN (${archiveListSql})
      )
    `;
    const companyRows = db.prepare(`
      ${baseCte}
      SELECT company_key AS company,
             SUM(COALESCE(qty,0)) AS qty,
             SUM(COALESCE(amount,0)) AS amount,
             SUM(COALESCE(invoice_count,0)) AS invoice_count,
             COUNT(*) AS count
      FROM filtered
      GROUP BY company_key
    `).all(...params);
    const topProducts = db.prepare(`
      ${baseCte}
      SELECT prod_code,
             COALESCE(MAX(NULLIF(prod_name,'')), prod_code) AS prod_name,
             SUM(COALESCE(qty,0)) AS qty,
             SUM(COALESCE(amount,0)) AS amount
      FROM filtered
      WHERE COALESCE(prod_code,'') <> ''
      GROUP BY prod_code
      HAVING amount <> 0 OR qty <> 0
    `).all(...params);
    // Top 10 สินค้า (2026-09-30, ผู้ใช้ขอ "คำนวณจากสินค้าย่อยทั้งหมด"): บรรทัดออเดอร์ของสินค้าชุด (มี item ย่อยใน
    // sales_line_components เช่น 90022-x / 90021-x) → หักยอดออกจากรหัสชุด แล้วกระจายให้สินค้าย่อยตามสัดส่วนจำนวนแพ็ค
    // (ราคาต่อหน่วยของสินค้าย่อยใน Express มีไม่ครบ จึงแบ่งตามจำนวน) · ช่วงเดือน/Sales/บริษัท ตามเงื่อนไขเดียวกับด้านบน
    const slmList = reqCodes;
    const setScope = !scope.all && !slmId ? cs.factSql(scope, { cust: 'o.cust_code', slm: 'o.slm_id' }) : null;
    let setRows = [];
    try {
      setRows = db.prepare(`
        WITH cl AS (SELECT order_id, seq_num, SUM(child_qty) AS tq FROM sales_line_components GROUP BY order_id, seq_num HAVING tq > 0),
        ln AS (
          SELECT l.order_id, l.seq_num, l.sku, l.line_value
          -- CROSS JOIN = บังคับลำดับ cl → l → o (planner เลือกเองแล้วช้ากว่า 3 เท่าบน DB จริง 2026-12-03 · ผลลัพธ์เท่าเดิม)
          FROM cl CROSS JOIN outbound_lines l ON l.order_id = cl.order_id AND l.seq_num = cl.seq_num
          CROSS JOIN outbound_orders o ON o.id = l.order_id
          WHERE substr(o.order_date, 1, 7) >= ? AND substr(o.order_date, 1, 7) <= ?
            AND UPPER(TRIM(o.company)) NOT IN (${archiveListSql})
            ${slmList.length ? `AND o.slm_id IN (${slmList.map(() => '?').join(',')})` : slmId && !scope.all ? 'AND 0' : ''}
            ${setScope ? `AND ${setScope.sql}` : ''}
            AND o.cust_code NOT IN (SELECT value FROM json_each(?))
        )
        SELECT 'p' AS k, ln.sku AS code, NULL AS name, SUM(ln.line_value) AS amt FROM ln GROUP BY ln.sku
        UNION ALL
        SELECT 'c', c.child_code, MAX(c.child_name), SUM(ln.line_value * c.child_qty / cl.tq)
        FROM ln JOIN sales_line_components c ON c.order_id = ln.order_id AND c.seq_num = ln.seq_num
        JOIN cl ON cl.order_id = ln.order_id AND cl.seq_num = ln.seq_num
        GROUP BY c.child_code
      `).all(startYm, endYm, ...slmList, ...(setScope ? setScope.params : []), ...ns.excludeSql(db).params);
    } catch (e) { console.warn('[dashboard] set explode:', e.message); }
    const prodMap = new Map(topProducts.map(r => [r.prod_code, { ...r, from_sets: 0 }]));
    for (const r of setRows) {
      const amt = Number(r.amt) || 0;
      if (r.k === 'p') { const cur = prodMap.get(r.code); if (cur) cur.amount -= amt; continue; }
      const cur = prodMap.get(r.code) || { prod_code: r.code, prod_name: null, qty: 0, amount: 0, from_sets: 0 };
      if (!cur.prod_name) cur.prod_name = db.prepare('SELECT name FROM products WHERE code = ?').get(r.code)?.name || r.name || r.code;
      cur.amount += amt; cur.from_sets += amt;
      prodMap.set(r.code, cur);
    }
    const topProductsOut = [...prodMap.values()].filter(r => r.amount > 0.5).sort((a, b) => b.amount - a.amount).slice(0, 10);
    const topCustomers = db.prepare(`
      ${baseCte}
      SELECT COALESCE(NULLIF(corporate,''), NULLIF(cust_name,''), NULLIF(cust_code,''), 'ไม่ระบุ') AS name,
             COUNT(DISTINCT NULLIF(cust_code,'')) AS branches,
             SUM(COALESCE(qty,0)) AS qty,
             SUM(COALESCE(amount,0)) AS amount
      FROM filtered
      GROUP BY name
      HAVING amount <> 0 OR qty <> 0
      ORDER BY amount DESC, qty DESC
      LIMIT 10
    `).all(...params);
    const companySales = {};
    for (const r of companyRows) {
      const company = normalizeCompanyScope(r.company);
      companySales[company] = {
        qty: Number(r.qty) || 0,
        amount: Number(r.amount) || 0,
        invoices: Number(r.invoice_count) || 0,
        count: Number(r.count) || 0,
      };
    }
    res.json({
      startYm,
      endYm,
      deduped: true,
      companySales,
      totalAmount: companyRows.reduce((a, r) => a + (Number(r.amount) || 0), 0),
      totalQty: companyRows.reduce((a, r) => a + (Number(r.qty) || 0), 0),
      topProducts: topProductsOut.map((r) => ({
        code: r.prod_code,
        name: r.prod_name || r.prod_code,
        qty: Number(r.qty) || 0,
        amount: Number(r.amount) || 0,
        from_sets: Number(r.from_sets) || 0,
      })),
      topCustomers: topCustomers.map((r) => ({
        name: r.name || 'ไม่ระบุ',
        branches: Number(r.branches) || 0,
        qty: Number(r.qty) || 0,
        amount: Number(r.amount) || 0,
      })),
    });
  });

  app.use('/api/v_sales_overview_sales_monthly', authed, makeCrudRouter(db, 'v_sales_overview_sales_monthly', {
    pk: 'prod_code',
    fields: ['ym', 'company', 'slm_owner', 'category', 'corporate', 'cust_code', 'cust_name',
      'prod_group', 'prod_code', 'prod_name', 'qty', 'amount', 'invoice_count'],
    readOnly: true,
    scope: salesScope({ cust: 'cust_code', slm: 'slm_owner' }),
  }));

  // รายชื่อลูกค้า CONSI (2026-09-29): getConsiCustomerRows() เดิมดึง v_sc_consi_monthly ทั้งตาราง (select ถูกละเลย
  // → ทุกคอลัมน์ ~9MB ต่อหน้า × หลายหน้า) แค่เพื่อเอารหัส/ชื่อลูกค้า — สรุปที่ server ให้เหลือแถวละลูกค้า
  app.get('/api/consi_customers', authed, (req, res) => {
    const sc = cs.factSql(scopeOf(req), { cust: 'cust_code', slm: 'slm_owner' });
    res.json(db.prepare(`
      SELECT cust_code, MAX(cust_name) AS cust_name, MAX(slm_owner) AS slm_owner
      FROM v_sales_overview_sales_monthly
      WHERE company = 'CONSI' AND cust_code IS NOT NULL AND cust_code <> '' AND cust_code <> '(none)' ${sc ? `AND ${sc.sql}` : ''}
      GROUP BY cust_code
    `).all(...(sc ? sc.params : [])));
  });

  // item ย่อยของสินค้าชุด CONSI (2026-09-29, เช่น 90022-x "กิจเอ็มอาหารพร้อมทาน") — จาก sales_line_components
  // (Express OESO remark ต่อบรรทัดออเดอร์) ผูกลูกค้า/วันที่ผ่าน outbound_orders; from/to = YYYY-MM ตรงกับหน้า CONSI
  app.get('/api/consi_components/parents', authed, (req, res) => {
    res.json(db.prepare("SELECT DISTINCT parent_sku FROM sales_line_components WHERE company = 'CONSI'").all().map(r => r.parent_sku));
  });
  // มุมมอง "แตกสินค้าชุดเข้าหมวดสินค้า" (2026-09-30) — ต่อ (สาขา × สินค้าชุด × สินค้าย่อย): จำนวนแพ็ค + มูลค่ากระจายตาม
  // สัดส่วนแพ็ค (line_value × child_qty / รวมแพ็คของบรรทัด) และยอดรวมของบรรทัดสินค้าชุดที่ถูกแตก (ไว้หักออกจากรหัสชุด)
  app.get('/api/consi_components/explode', authed, (req, res) => {
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!/^\d{4}-\d{2}$/.test(from) || !/^\d{4}-\d{2}$/.test(to)) return res.status(400).json({ error: 'from, to (YYYY-MM) are required' });
    const cte = `WITH cl AS (SELECT order_id, seq_num, SUM(child_qty) AS tq FROM sales_line_components WHERE company = 'CONSI' GROUP BY order_id, seq_num HAVING tq > 0),
      ln AS (SELECT l.order_id, l.seq_num, l.sku, l.qty, l.line_value, o.cust_code FROM cl
        JOIN outbound_lines l ON l.order_id = cl.order_id AND l.seq_num = cl.seq_num
        JOIN outbound_orders o ON o.id = l.order_id
        WHERE o.company = 'CONSI' AND substr(o.order_date, 1, 7) >= ? AND substr(o.order_date, 1, 7) <= ?)`;
    const children = db.prepare(`${cte}
      SELECT ln.cust_code, ln.sku AS parent_sku, c.child_code, MAX(c.child_name) AS child_name, MAX(p.name) AS product_name, MAX(p.group_name) AS group_name,
             SUM(c.child_qty) AS packs, SUM(ln.line_value * c.child_qty / cl.tq) AS amount
      FROM ln JOIN sales_line_components c ON c.order_id = ln.order_id AND c.seq_num = ln.seq_num
      JOIN cl ON cl.order_id = ln.order_id AND cl.seq_num = ln.seq_num
      LEFT JOIN products p ON p.code = c.child_code
      GROUP BY ln.cust_code, ln.sku, c.child_code`).all(from, to);
    const parents = db.prepare(`${cte} SELECT cust_code, sku AS parent_sku, SUM(qty) AS qty, SUM(line_value) AS amount FROM ln GROUP BY cust_code, sku`).all(from, to);
    res.json({ children, parents });
  });
  // เอกสาร (ใบสั่งขายฝากขาย CONSI) ที่มีสินค้าย่อยนี้ในสินค้าชุด — ?parent&child&cust&from&to
  app.get('/api/consi_components/docs', authed, (req, res) => {
    const { parent = '', child = '', cust = '', from = '', to = '' } = req.query;
    if (!parent || !child || !/^\d{4}-\d{2}$/.test(from) || !/^\d{4}-\d{2}$/.test(to)) return res.status(400).json({ error: 'parent, child, from, to are required' });
    const custs = String(cust).split(',').map(s => s.trim()).filter(Boolean);
    res.json(db.prepare(`
      SELECT o.order_no, o.order_date, o.dlv_date, o.cust_code, o.doc_status, c.child_qty, c.note, l.qty AS parent_qty, l.line_value AS parent_value
      FROM sales_line_components c JOIN outbound_orders o ON o.id = c.order_id
      LEFT JOIN outbound_lines l ON l.order_id = c.order_id AND l.seq_num = c.seq_num
      WHERE c.company = 'CONSI' AND c.parent_sku = ? AND c.child_code = ?
        AND substr(o.order_date, 1, 7) >= ? AND substr(o.order_date, 1, 7) <= ?
        ${custs.length ? `AND o.cust_code IN (${custs.map(() => '?').join(',')})` : ''}
      ORDER BY o.order_date DESC, o.order_no DESC LIMIT 2000`).all(String(parent), String(child), from, to, ...custs));
  });
  app.get('/api/consi_components', authed, (req, res) => {
    const parent = String(req.query.parent || '').trim();
    const custs = [...new Set(String(req.query.cust || '').split(',').map(s => s.trim()).filter(Boolean))];
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!parent || !/^\d{4}-\d{2}$/.test(from) || !/^\d{4}-\d{2}$/.test(to)) {
      return res.status(400).json({ error: 'parent, from, to (YYYY-MM) are required' });
    }
    const where = ["c.company = 'CONSI'", 'c.parent_sku = ?', 'substr(o.order_date, 1, 7) >= ?', 'substr(o.order_date, 1, 7) <= ?'];
    const params = [parent, from, to];
    if (custs.length) { where.push(`o.cust_code IN (${custs.map(() => '?').join(',')})`); params.push(...custs); }
    res.json(db.prepare(`
      SELECT c.child_code, MAX(c.child_name) AS child_name, MAX(p.name) AS product_name, MAX(p.group_name) AS group_name, SUM(c.child_qty) AS qty, COUNT(DISTINCT c.order_id) AS orders
      FROM sales_line_components c JOIN outbound_orders o ON o.id = c.order_id
      LEFT JOIN products p ON p.code = c.child_code
      WHERE ${where.join(' AND ')}
      GROUP BY c.child_code
      ORDER BY qty DESC
    `).all(...params));
  });

  app.use('/api/v_sc_consi_monthly', authed, makeCrudRouter(db, 'v_sc_consi_monthly', {
    pk: 'prod_code',
    fields: ['ym', 'company', 'slm_owner', 'category', 'corporate', 'cust_code', 'cust_name',
      'prod_group', 'prod_code', 'prod_name', 'qty', 'amount', 'invoice_count'],
    readOnly: true,
    scope: salesScope({ cust: 'cust_code', slm: 'slm_owner' }),
  }));

  // นับแถวตารางใหญ่ 0.5 วิ/ครั้ง และ Dashboard เรียกทุกครั้งที่เปิด — แคช 60 วิ (จำนวนการจองเปลี่ยนนอกรอบ sync จึงไม่ใช้ version)
  // (2026-10-19) วัดจริงบน DB จริงตอนนี้ 3.6 วิ (สแกน sales_transactions หา SKU กำพร้า) และ node:sqlite เป็น synchronous
  // → ระหว่างนั้น request อื่นของ Dashboard รอคิวจนหมดเวลา ("Dashboard summary/invoice sales/confidence timeout")
  // ผลลัพธ์ไม่ขึ้นกับผู้ใช้ จึงแคชก้อนเดียวร่วมกันทุกคน 5 นาที (เดิมแคชแยกรายคน 60 วิ = แทบทุกครั้งที่เปิดหน้าต้องคำนวณใหม่)
  // (2026-10-20, code review) แก้ที่ต้นเหตุ: ตัวเลขหนักนับตอน sync เก็บใน sc_data_counts (lib/dataCounts.js) view เหลือ ~70 ms
  // → เลิกแคช 5 นาที (ทำให้เวลา sync ล่าสุด / สถานะ Bplus ค้าง) · แคชสั้น 15 วิ ร่วมกันทุกคน กันเปิดหน้าพร้อมกันหลายคน
  app.use('/api/v_sc_data_confidence', authed, cacheJson(db, { ttlMs: 15 * 1000, versioned: false, perUser: false }), makeCrudRouter(db, 'v_sc_data_confidence', {
    pk: 'so_count',
    fields: ['so_count', 'line_count', 'active_booking_count', 'orders_without_line',
      'active_product_count', 'orphan_sku_sales_count', 'orphan_sku_consi_count', 'orphan_sku_stock_count', 'synced_at',
      'bplus_synced_at', 'bplus_status', 'bplus_message'],
    readOnly: true,
  }));

  app.use('/api/v_sc_import_health_by_company', authed, makeCrudRouter(db, 'v_sc_import_health_by_company', {
    pk: 'company',
    fields: ['company', 'order_count', 'tx_count', 'distinct_sku_count', 'orphan_sku_count', 'min_order_date', 'max_order_date'],
    readOnly: true,
  }));

  app.use('/api/v_sc_booking_summary_by_sku', authed, makeCrudRouter(db, 'v_sc_booking_summary_by_sku', {
    pk: 'sku',
    fields: ['sku', 'sku_name', 'booking_count', 'total_qty', 'po_qty', 'so_qty', 'produce_qty',
      'latest_receive_date', 'stock_qty', 'latest_created_at'],
    readOnly: true,
  }));

  // FIXED (2026-08-05, security review): `console.error(err)` on a raw Error object prints every
  // own enumerable property via util.inspect, not just message/stack — body-parser attaches a `.body`
  // property (the raw request body text) to the SyntaxError it throws on malformed JSON, so a
  // request like `{uid:SADM,password:...}` (unquoted keys — invalid JSON) got its literal
  // uid/password logged in plaintext to service-stderr-*.log every time. Log only message+stack now.
  // Purely a logging change — no effect on any response, read or write.
  app.use((err, req, res, next) => {
    console.error(err && err.stack ? err.stack : (err && err.message) || String(err));
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}

module.exports = { buildApp };
