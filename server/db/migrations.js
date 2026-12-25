// Adds columns to already-live tables on machines that were provisioned before this column existed.
// schema.sql's CREATE TABLE IF NOT EXISTS can't do this (it no-ops once the table exists at all), and
// SQLite has no ADD COLUMN IF NOT EXISTS, so each addition is guarded by its own PRAGMA table_info check.
function columnExists(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
}

function addColumnIfMissing(db, table, col, ddl) {
  if (!columnExists(db, table, col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    console.log(`[migrations] added ${table}.${col}`);
  }
}

function runMigrations(db) {
  // customer_profiles: 'name' was referenced by app.js/index.html since the table's introduction but
  // was never actually in schema.sql, so every insert failed silently — see server/app.js's
  // /api/customer_profiles mount for the fields list this restores parity with.
  addColumnIfMissing(db, 'customer_profiles', 'name', 'name TEXT');
  // AI-assisted corporate grouping confirm workflow (see server/routes/aiGrouping.js).
  addColumnIfMissing(db, 'customer_profiles', 'corp_source', "corp_source TEXT NOT NULL DEFAULT 'manual'");
  addColumnIfMissing(db, 'customer_profiles', 'corp_confidence', 'corp_confidence REAL');
  addColumnIfMissing(db, 'customer_profiles', 'corp_confirmed', 'corp_confirmed INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'customer_profiles', 'corp_confirmed_by', 'corp_confirmed_by TEXT');
  addColumnIfMissing(db, 'customer_profiles', 'corp_confirmed_at', 'corp_confirmed_at TEXT');
  addColumnIfMissing(db, 'customer_profiles', 'branch', 'branch TEXT');
  // invoice_sales_monthly predates the slm_code dimension (see db/schema.sql). Wrong the first time:
  // added the column and assumed the stale 3-column PK (company,ym,cust_code) wouldn't matter since
  // syncInvoiceSales() DELETEs+re-INSERTs per company — missed that it now inserts one row per
  // *distinct slm_code* for the same customer/month, which the old PK rejects outright. Confirmed
  // live: every sync since that change failed with "UNIQUE constraint failed" (service-stderr.log),
  // silently leaving every row's slm_code at its default '' — the salesperson breakdown had nothing
  // to build from. SQLite can't ALTER a PRIMARY KEY, so recreate the table; it's fully disposable
  // (rebuilt whole from ARTRN every 5-minute sync), so dropping it costs nothing but one cycle's wait.
  addColumnIfMissing(db, 'invoice_sales_monthly', 'slm_code', "slm_code TEXT NOT NULL DEFAULT ''");
  const invPk = db.prepare('PRAGMA table_info(invoice_sales_monthly)').all().filter((c) => c.pk > 0).map((c) => c.name);
  if (!invPk.includes('slm_code')) {
    db.exec(`
      DROP TABLE invoice_sales_monthly;
      CREATE TABLE invoice_sales_monthly (
        company TEXT NOT NULL, ym TEXT NOT NULL, cust_code TEXT NOT NULL, slm_code TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL DEFAULT 0, invoice_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (company, ym, cust_code, slm_code)
      );
      CREATE INDEX IF NOT EXISTS idx_invoice_sales_ym ON invoice_sales_monthly(ym);
      CREATE INDEX IF NOT EXISTS idx_invoice_sales_company ON invoice_sales_monthly(company);
    `);
    console.log('[migrations] recreated invoice_sales_monthly with PK (company,ym,cust_code,slm_code)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoice_sales_slm ON invoice_sales_monthly(slm_code)');
  // Emergency DB-side guard used only while an already-running Windows service still has the old
  // importer loaded. The current importer excludes LF/LE/LG directly; once this migration runs in a
  // restarted service, remove the temporary adjustment objects so new syncs cannot double-subtract.
  db.exec(`
    DROP TRIGGER IF EXISTS trg_invoice_sales_exclude_doc_prefix_adjust;
    DROP TABLE IF EXISTS _invoice_sales_excluded_doc_adjustments;
  `);
  // TSS ARTRN RECTYP='0' AI69... invoices (2026-02-02..2026-02-08) are revenue-bearing and are
  // included by Express's sales report. New sync code includes RECTYP='0' directly, but production
  // service processes may keep an already-loaded worker until the Windows service is restarted. These
  // idempotent triggers keep the two known AI69 rollup keys correct if that old worker refreshes
  // invoice_sales_monthly before the service can be restarted. The amount guards prevent double-counting
  // once the new importer is active.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_invoice_sales_tss_ai69_patch_0001
    AFTER INSERT ON invoice_sales_monthly
    WHEN NEW.company='TSS' AND NEW.ym='2026-02' AND NEW.cust_code='01-OK-0001' AND NEW.slm_code='ON-001' AND NEW.amount < 300000
    BEGIN
      UPDATE invoice_sales_monthly
      SET amount = amount + 299268.62,
          invoice_count = invoice_count + 294
      WHERE company=NEW.company AND ym=NEW.ym AND cust_code=NEW.cust_code AND slm_code=NEW.slm_code;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_invoice_sales_tss_ai69_patch_0002
    AFTER INSERT ON invoice_sales_monthly
    WHEN NEW.company='TSS' AND NEW.ym='2026-02' AND NEW.cust_code='01-OK-0002' AND NEW.slm_code='ON-001' AND NEW.amount < 1000
    BEGIN
      UPDATE invoice_sales_monthly
      SET amount = amount + 1680.37,
          invoice_count = invoice_count + 1
      WHERE company=NEW.company AND ym=NEW.ym AND cust_code=NEW.cust_code AND slm_code=NEW.slm_code;
    END;
  `);

  // products.unit: STMAS.QUCOD (stock unit) was never synced before — every row silently fell back
  // to the column default 'กก.' regardless of the item's real unit (e.g. sold by "แพ" — pack — not
  // weight). See syncProducts()'s upsert in importFromExpress.js for the sync side.
  addColumnIfMissing(db, 'products', 'unit', "unit TEXT NOT NULL DEFAULT 'กก.'");
  // products.standard_price: optional selling price from Express STMAS (SELLPR*), used as a draft fallback.
  addColumnIfMissing(db, 'products', 'standard_price', 'standard_price REAL');
  // products.price_company (2026-09-23): which company's STMAS supplied standard_price — TSS keys its
  // prices in as net cost (ราคาทุนสุทธิ), so ใบเคาะราคา must reverse-calculate a selling price from it.
  addColumnIfMissing(db, 'products', 'price_company', 'price_company TEXT');
  // products.created_date / first_movement_date (2026-10-22): อายุสินค้าสำหรับ "สินค้าใหม่" ใน tgm-wms ABC Analysis —
  // created_date = STMAS.CREDAT, first_movement_date = วันแรกใน stock_movements_daily (ใช้เมื่อ CREDAT ว่าง)
  addColumnIfMissing(db, 'products', 'created_date', 'created_date TEXT');
  addColumnIfMissing(db, 'products', 'first_movement_date', 'first_movement_date TEXT');

  // stock_movements_wms_daily.return_qty/writeoff_qty: added 2026-08-17 — PM (customer returns) and
  // XX (waste/spoilage write-offs) used to fall through every WMS_*_PREFIXES bucket uncategorized and
  // were silently dropped from this table entirely. See importFromExpress.js's WMS_RETURN_PREFIXES/
  // WMS_WRITEOFF_PREFIXES for the sync side.
  addColumnIfMissing(db, 'stock_movements_wms_daily', 'return_qty', 'return_qty REAL NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'stock_movements_wms_daily', 'writeoff_qty', 'writeoff_qty REAL NOT NULL DEFAULT 0');

  // stock_movements_daily.pm_qty: added 2026-09-30 — the PM (customer return) part of received_qty,
  // per warehouse (received_qty itself still includes it, unchanged for every existing reader).
  // tgm-wms's StockCountSummaryPage backs out same-day receipts from the Express figure but counts PM
  // as belonging to that day ("เอกสารหัว PM นับเข้าเป็นของวันนั้นๆ ด้วย"), so it subtracts
  // received_qty - pm_qty instead.
  addColumnIfMissing(db, 'stock_movements_daily', 'pm_qty', 'pm_qty REAL NOT NULL DEFAULT 0');
  // stock_movements_daily.wms_received_qty: added 2026-09-30 — the WMS "รับเข้า" prefixes only
  // (WMS_RECEIVED_PREFIXES: RH/RS/CP/JX/JT), per warehouse. received_qty is Express's broader bucket
  // (also RC/RR/RN/RI/JU/JW/PM and POSOPR-fallback prefixes — a paired JU+CP receipt lands there
  // twice), so backing it out over-subtracted on StockCountSummaryPage; this is the exact figure the
  // company-wide "net" path already backs out via stock_movements_wms_daily.received_qty.
  addColumnIfMissing(db, 'stock_movements_daily', 'wms_received_qty', 'wms_received_qty REAL NOT NULL DEFAULT 0');

  // stock_movements_wms_daily.received_value: added 2026-08-18 — TRNVAL summed from RH/RS receiving
  // rows, purchase-cost basis for tgm-wms's conversion-BOM average-cost feature. See
  // importFromExpress.js's RH_RS_PREFIXES for the sync side.
  addColumnIfMissing(db, 'stock_movements_wms_daily', 'received_value', 'received_value REAL NOT NULL DEFAULT 0');

  // stock_movements_wms_daily.dispatched_qty: added 2026-08-19 — VL/LT/TP prefixes (destination side,
  // any non-01 warehouse), separate from consi_qty/transfer_qty because these span many real branch
  // destinations, not just the 03/04/05 consignment pool. Used only by tgm-wms's StockCountSummaryPage.
  // See importFromExpress.js's WMS_DISPATCHED_PREFIXES for the sync side.
  addColumnIfMissing(db, 'stock_movements_wms_daily', 'dispatched_qty', 'dispatched_qty REAL NOT NULL DEFAULT 0');

  // promo_docs.create_date/doc_ref: added 2026-08-26 — document creation date and Express's YOUREF
  // reference number, requested as extra columns on the promo history page. See syncPromoDocs()'s
  // comment in importFromExpress.js for the DBF-field mapping.
  addColumnIfMissing(db, 'promo_docs', 'create_date', 'create_date TEXT');
  addColumnIfMissing(db, 'promo_docs', 'doc_ref', 'doc_ref TEXT');
  // Index lives here, not in schema.sql, because this runs AFTER the column is guaranteed to exist —
  // see schema.sql's comment on this same index for the crash this avoids.
  db.exec('CREATE INDEX IF NOT EXISTS idx_promo_docs_create_date ON promo_docs(create_date)');

  // outbound_orders.dlv_date: added 2026-08-27 — tgm-wms's "SO ล่วงหน้า" was filtering/bucketing by
  // order_date (when the order was placed) instead of the customer's actual expected delivery date,
  // so an order created outside the viewed date range never showed even when its delivery date fell
  // inside it. See schema.sql's comment on this column and importFromExpress.js's syncSales() for the
  // DBF-field mapping (OESO.DBF's DLVDAT).
  addColumnIfMissing(db, 'outbound_orders', 'dlv_date', 'dlv_date TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_outbound_orders_dlv_date ON outbound_orders(dlv_date)');

  // promo_drafts: gp_pct/cost_price/cost_start_date/cost_end_date/discount_scope/equipment/updated_by
  // were added here 2026-09 for the "สร้างใบโปรใหม่" redesign — SUPERSEDED 2026-09-11 by the
  // header/lines split below (cost_start_date/cost_end_date/discount_scope/equipment/updated_by moved
  // to the new promo_draft_headers table; gp_pct/cost_price are still line-level and live inline on
  // the new slim promo_drafts shape's CREATE TABLE instead of via addColumnIfMissing). Removed the old
  // addColumnIfMissing calls entirely — they used to re-add these columns to promo_drafts on every
  // startup regardless of shape, which on a FRESH install meant they'd get re-added right back onto
  // the new slim table seconds after schema.sql created it without them (confirmed live in a fresh-DB
  // test before this fix). The shape-detection block below handles both cases correctly without them.

  // audit_log.target: index added now that the promo-draft redesign actually filters by it (a
  // per-document "ประวัติการแก้ไข" trail) — the column existed from the start but nothing queried by
  // it before, so no index existed.
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target)');

  // promo_drafts header/lines split (2026-09-11, "ใบเคาะราคา" v2) — promo_drafts used to carry BOTH
  // document-level fields (promo_name, condition_type, ...) AND line-level fields (cust_code, sku, ...)
  // in one row per branch×SKU, which duplicated the header across every fanned-out row. That became a
  // real problem once v2 needed document-only data (approval routing state, NPD/off-contract/marketing
  // checkboxes, file attachments, a free-form other-costs table) — see server/db/schema.sql's comment
  // on promo_draft_headers for the full reasoning. schema.sql now defines the FINAL slim shape for
  // promo_drafts (CREATE TABLE IF NOT EXISTS, so it only takes effect on a brand-new DB); an
  // already-provisioned DB still has the OLD wide table under that name (schema.sql's IF NOT EXISTS
  // already no-op'd against it by the time this runs), so it must be dropped and recreated here —
  // same pattern as the invoice_sales_monthly PK recreate above. Confirmed directly against the real
  // production DB on 2026-09-11 that promo_drafts had 0 rows (the feature shipped 2026-09-08, nobody
  // had used it yet) — safe to drop outright. Still guard defensively in case some OTHER environment
  // reaches this with real rows already in the old shape: abort loudly rather than silently discard.
  const promoDraftsCols = db.prepare('PRAGMA table_info(promo_drafts)').all().map((c) => c.name);
  const promoDraftsIsOldShape = promoDraftsCols.includes('promo_name'); // only the pre-split shape had this
  if (promoDraftsIsOldShape) {
    const { n: promoDraftsRowCount } = db.prepare('SELECT COUNT(*) AS n FROM promo_drafts').get();
    if (promoDraftsRowCount > 0) {
      throw new Error(
        `promo_drafts has ${promoDraftsRowCount} existing row(s) in the old (pre-header-split) shape — ` +
        'refusing to auto-migrate and silently drop real data. Back up promo_drafts and migrate its rows ' +
        'into promo_draft_headers/promo_drafts (new slim shape) by hand before rerunning.'
      );
    }
    // FIXED (2026-09-13, /code-review): DROP+CREATE used to be two separate, unwrapped statements —
    // if the process died in the gap (service restart mid-boot, OOM, power loss), promo_drafts would
    // be left missing entirely, and the promoDraftsIsOldShape guard above (PRAGMA table_info on a
    // now-nonexistent table returns no columns) would never re-trigger this block on the next boot,
    // so every /api/promo_drafts route would 400 forever until someone noticed. Wrapping in a
    // transaction (this codebase's established convention for atomic writes) makes the whole
    // drop+recreate all-or-nothing.
    try {
      db.exec('BEGIN');
      db.exec('DROP TABLE promo_drafts');
      db.exec(`
        CREATE TABLE promo_drafts (
          id             TEXT PRIMARY KEY,
          draft_no       TEXT NOT NULL,
          corporate      TEXT,
          cust_code      TEXT NOT NULL,
          cust_name      TEXT,
          sku            TEXT NOT NULL,
          sku_name       TEXT,
          equipment_set  TEXT,
          normal_price   REAL,
          unit_price     REAL NOT NULL DEFAULT 0,
          discount_pct   REAL,
          gp_pct         REAL,
          cost_price     REAL,
          estimated_qty  REAL,
          start_date     TEXT,
          due_date       TEXT,
          created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX IF NOT EXISTS idx_promo_drafts_draft_no ON promo_drafts(draft_no);
        CREATE INDEX IF NOT EXISTS idx_promo_drafts_cust_sku ON promo_drafts(cust_code, sku);
      `);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    console.log('[migrations] dropped old-shape promo_drafts (confirmed empty) — recreated slim lines-only shape');
  }

  // promo_drafts.weight (2026-09-16, code-review batch): per-line pack weight (กก.), user-entered,
  // shown alongside the price breakdown — no auto-fill source exists yet, purely a new input field.
  addColumnIfMissing(db, 'promo_drafts', 'weight', 'weight REAL');
  addColumnIfMissing(db, 'promo_drafts', 'equipment_set', 'equipment_set TEXT');
  // promo_drafts.gp_pct/cost_price (already existed) now specifically mean the "ราคาปกติ" side of the
  // 3-column breakdown (ราคาขาย/GP%/ราคาทุนสุทธิ); these two new columns are the same breakdown for the
  // "ราคาโปรโมชั่น" side (unit_price), since the two sides can have the SKU cost calculated from
  // different selling prices even off the same GP% — see index.html's draftLineCost()/2026-09-16 note.
  addColumnIfMissing(db, 'promo_drafts', 'gp_pct_promo', 'gp_pct_promo REAL');
  addColumnIfMissing(db, 'promo_drafts', 'cost_price_promo', 'cost_price_promo REAL');
  addColumnIfMissing(db, 'promo_drafts', 'estimated_qty', 'estimated_qty REAL');

  // promo_drafts.is_sub_item (2026-09-16, ข้อ 4.4; ขยายรองรับ 1.1.1 เพิ่มเติมวันเดียวกัน): รหัสสินค้าที่
  // ขึ้นต้นด้วย "9" คือรหัสราคาพิเศษที่จับสินค้าจริงหลายรายการรวมกัน — ผู้ใช้กด "+ เพิ่มรายการย่อย" ใต้บรรทัด
  // รหัส 9 แล้วบรรทัดย่อยที่ตามมาจะถูก flag ไว้ตรงนี้ เก็บเป็น "ความลึก" ไม่ใช่ boolean อีกต่อไป: 0=บรรทัด
  // หลัก, 1=รายการย่อย (1.1), 2=รายการย่อยของย่อย (1.1.1 — เมื่อ SKU ของรายการย่อยชั้น 1 เองก็ขึ้นต้นด้วย 9)
  // — จำกัดไว้ที่ 2 ชั้นกันการซ้อนไม่รู้จบ (client แสดงผลเป็นเลขลำดับ 1.1/1.1.1/1.2 ใต้บรรทัดหลัก 1 — ดู
  // index.html's draftRenderLines()/_draftLineNumbers()) แต่ละบรรทัดย่อยยังเป็นสินค้าจริงที่มี SKU/ราคา/
  // ปริมาณของตัวเองครบ ไม่ต่างจากบรรทัดทั่วไป แค่เลขลำดับที่แสดงผลต่างกันเท่านั้น — ไม่ต้องมี "group id" เพิ่ม
  // เพราะบรรทัดย่อยจะถูกเก็บเรียงถัดจากบรรทัดแม่ของมันเสมอ (ลำดับแถวอาศัย created_at เดียวกับที่ระบบนี้
  // พึ่งพาอยู่แล้วสำหรับการจับคู่ branch×SKU ตอนโหลดกลับ)
  addColumnIfMissing(db, 'promo_drafts', 'is_sub_item', 'is_sub_item INTEGER DEFAULT 0');

  // customer_profiles.gp_pct (2026-09-16): ใบเคาะราคา's per-line GP% now defaults from this customer
  // master value instead of being typed from scratch every time — see index.html's draftLineField()/
  // draftMsToggle() for where this gets read as the default.
  addColumnIfMissing(db, 'customer_profiles', 'gp_pct', 'gp_pct REAL');

  // promo_draft_headers.promo_no (2026-09-16): a SECOND, separate running number issued atomically
  // only once a document clears final approval — the document is then renamed "ใบโปรโมชั่น" in the UI
  // and keeps its original doc_no (PC-series) as a back-reference. Nullable (most rows never reach
  // approval), so a plain UNIQUE column constraint isn't addable via ALTER TABLE in SQLite — use a
  // partial unique index instead (allows unlimited NULLs, still rejects a real duplicate promo_no).
  addColumnIfMissing(db, 'promo_draft_headers', 'promo_no', 'promo_no TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_pdh_promo_no ON promo_draft_headers(promo_no) WHERE promo_no IS NOT NULL');

  // ใบเคาะราคา (2026-09-23): ส่วนลดท้ายบิล% ต่อฝั่ง (ปกติ/โปร — หักต่อจาก GP ในสูตรทุนสุทธิ), Compensate
  // (บาท/หน่วย ฝั่งโปร — ราคาขายโปร = ราคาปกติ − compensate) และหัวเอกสาร "มี Compensate" (บังคับกรอกทุก
  // บรรทัด) + รูปแบบการจัดจำหน่ายพิเศษ (ข้อความอิสระ)
  addColumnIfMissing(db, 'promo_drafts', 'bill_disc_pct', 'bill_disc_pct REAL');
  addColumnIfMissing(db, 'promo_drafts', 'bill_disc_pct_promo', 'bill_disc_pct_promo REAL');
  addColumnIfMissing(db, 'promo_drafts', 'compensate', 'compensate REAL');
  addColumnIfMissing(db, 'promo_draft_headers', 'has_compensate', 'has_compensate INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'promo_draft_headers', 'special_distribution', 'special_distribution TEXT');

  // ลายเซ็น (2026-09-23, แบบเดียวกับ e-memo): รูปลายเซ็นประจำตัวผู้ใช้ (PNG data URL) แยกตารางจาก sc_users
  // เพื่อไม่ให้รายชื่อผู้ใช้ที่ทุกหน้าโหลดพ่วงรูปไปด้วย — ตอนอนุมัติ server snapshot รูปนี้ลง approver entry
  // ใน levels_json (เปลี่ยนลายเซ็นทีหลังไม่กระทบเอกสารที่อนุมัติไปแล้ว)
  db.exec(`CREATE TABLE IF NOT EXISTS user_signatures (
    uid        TEXT PRIMARY KEY,
    image      TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  // promo_draft_headers.approval_history_json: ขั้นอนุมัติที่ผ่านไปแล้วก่อนถูกส่งต่อผู้บริหาร — เดิม levels_json
  // ถูกแทนที่ด้วยขั้นผู้บริหารทั้งก้อน ทำให้ชื่อ/เวลา/ลายเซ็นผู้อนุมัติขั้นปกติหายไปจากเอกสาร
  // หัวข้อเพิ่มตามฟอร์มใบเคาะกระดาษ (2026-09-24): สถานที่ขาย / ประเภทสินค้า / ค่าแรกเข้า-ลงสื่อ เก็บเป็น JSON ก้อนเดียว
  // คอมเมนต์ลอยปักตำแหน่งในเอกสาร (2026-09-24): anchor = "<key>|<ป้ายชื่อ>" เช่น "cell:TG0026:9|TG0026 · GP%"
  // แถวที่มี anchor ใช้ sku = '' (คอมเมนต์รายบรรทัดเดิมยังใช้ sku ตามเดิม)
  addColumnIfMissing(db, 'promo_draft_line_comments', 'anchor', 'anchor TEXT');
  addColumnIfMissing(db, 'promo_draft_headers', 'form_extra_json', "form_extra_json TEXT NOT NULL DEFAULT '{}'");
  addColumnIfMissing(db, 'promo_draft_headers', 'approval_history_json', "approval_history_json TEXT NOT NULL DEFAULT '[]'");
  // เส้นทางอนุมัติหลายแบบ (2026-09-24): ว่าง = เส้นทางมาตรฐาน ('promo_draft'), มีค่า = 'promo_draft@<route_id>'
  addColumnIfMissing(db, 'promo_draft_headers', 'route_id', 'route_id TEXT');
  addColumnIfMissing(db, 'promo_draft_headers', 'route_name', 'route_name TEXT');
  // ลิงก์อนุมัติทางอีเมล (2026-09-23, แบบ e-memo): 1 token ต่อผู้อนุมัติต่อขั้นที่ถูกแจ้ง — ใช้ได้เฉพาะตอนที่
  // เอกสารยังรออนุมัติ อยู่ขั้นเดิม และผู้อนุมัติคนนั้นยังไม่ได้ตัดสินใจ (ตรวจซ้ำทุกครั้งใน routes/promoEmailApprove.js)
  db.exec(`CREATE TABLE IF NOT EXISTS promo_approval_tokens (
    token       TEXT PRIMARY KEY,
    draft_no    TEXT NOT NULL,
    uid         TEXT NOT NULL,
    status      TEXT NOT NULL,
    level_index INTEGER NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    used_at     TEXT
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_pat_draft ON promo_approval_tokens(draft_no)');

  // invoice_lines (2026-09-17): STCRD invoice-level item lines for route-billing fallback
  // when an ARTRN invoice has no linked SO number.
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_lines (
      company     TEXT NOT NULL,
      doc_num     TEXT NOT NULL,
      seq_num     TEXT,
      doc_date    TEXT,
      sku         TEXT,
      sku_name    TEXT,
      warehouse   TEXT,
      qty         REAL NOT NULL DEFAULT 0,
      unit_code   TEXT,
      unit_factor REAL,
      line_value  REAL,
      ref_num     TEXT,
      updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (company, doc_num, seq_num, sku, warehouse)
    );
    CREATE INDEX IF NOT EXISTS idx_invoice_lines_doc ON invoice_lines(doc_num);
    CREATE INDEX IF NOT EXISTS idx_invoice_lines_sku ON invoice_lines(sku);
  `);

  // outbound_lines.seq_num + sales_line_components (2026-09-17): keep Express OESOIT.SEQNUM
  // so ARTRNRM line notes can be promoted into a reusable per-order child SKU table for 90022 packs.
  addColumnIfMissing(db, 'outbound_lines', 'seq_num', 'seq_num TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_outbound_lines_order_seq ON outbound_lines(order_id, seq_num)');
  db.exec(`
    CREATE TABLE IF NOT EXISTS sales_line_components (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      company       TEXT NOT NULL,
      order_id      TEXT NOT NULL,
      order_no      TEXT NOT NULL,
      seq_num       TEXT NOT NULL,
      parent_sku    TEXT,
      child_code    TEXT NOT NULL,
      child_name    TEXT,
      child_qty     REAL NOT NULL DEFAULT 0,
      note          TEXT,
      updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE(company, order_no, seq_num, child_code, note)
    );
    CREATE INDEX IF NOT EXISTS idx_sales_line_components_order ON sales_line_components(order_id);
    CREATE INDEX IF NOT EXISTS idx_sales_line_components_parent ON sales_line_components(parent_sku);
    CREATE INDEX IF NOT EXISTS idx_sales_line_components_child ON sales_line_components(child_code);
  `);

  // invoices.route_code/route_name (2026-09-16, สายรถ feature — see ROUTE_TABTYP in
  // importFromExpress.js): ARTRN.AREACOD resolved via ISTAB TABTYP='41' at sync time.
  addColumnIfMissing(db, 'invoices', 'route_code', 'route_code TEXT');
  addColumnIfMissing(db, 'invoices', 'route_name', 'route_name TEXT');
  // invoices.ship_to_code/ship_to_address (2026-09-17, สายรถ feature): ARTRN.SHIPTO resolved by
  // joining ARSHIP.DBF on CUSCOD+SHIPTO at sync time so tgm-wms can print the real delivery place.
  addColumnIfMissing(db, 'invoices', 'ship_to_code', 'ship_to_code TEXT');
  addColumnIfMissing(db, 'invoices', 'ship_to_address', 'ship_to_address TEXT');
  // invoices.remark (2026-10-27, tgm-wms "แยกบิลตามสายส่ง"): หมายเหตุท้ายบิลจาก ARTRNRM.DBF — บิล OL (ออนไลน์)
  // เก็บชื่อ/เบอร์/ที่อยู่ผู้รับไว้ที่นี่ ไม่มีใน ARSHIP
  addColumnIfMissing(db, 'invoices', 'remark', 'remark TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_route_code ON invoices(route_code)');
  // Dashboard and Sales Overview read current-year aggregates by month and salesperson on every open.
  // Keep those reads index-backed so the single SQLite-backed API does not stall the UI as history grows.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sales_ov_ym_slm ON v_sales_overview_sales_monthly(ym, slm_owner);
    CREATE INDEX IF NOT EXISTS idx_sales_ov_ym_company ON v_sales_overview_sales_monthly(ym, company);
    CREATE INDEX IF NOT EXISTS idx_sales_ov_prod ON v_sales_overview_sales_monthly(prod_code);
    CREATE INDEX IF NOT EXISTS idx_sales_ov_cust ON v_sales_overview_sales_monthly(cust_code);
  `);

  // express_stock_snapshots (2026-09-28): ยอด Express ที่ tgm-wms freeze ไว้รายวัน ย้ายมาจาก Supabase ของ
  // tgm-wms — ดู routes/expressSnapshots.js. source = auto (ระบบคำนวณ) / manual (กรอกเอง) / csv (นำเข้าไฟล์)
  db.exec(`
    CREATE TABLE IF NOT EXISTS express_stock_snapshots (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      sku_code      TEXT NOT NULL,
      snapshot_date TEXT NOT NULL,
      kind          TEXT NOT NULL,
      qty           REAL NOT NULL DEFAULT 0,
      unit          TEXT,
      source        TEXT NOT NULL DEFAULT 'auto',
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE(snapshot_date, kind, sku_code)
    );
  `);
  // ห้อง SHOP3 ใช้ kind แบบมีคำนำหน้าห้อง (เช่น "SHOP3:net_no10") ในตารางเดียวกันนี้ — ไม่ต้องเพิ่มคอลัมน์

  // ยอดสต็อก/ความเคลื่อนไหวของห้องสต็อกเพิ่มเติม (2026-10-22, SHOP3 = SHOP TGM RAMA III) — โครงเดียวกับ stock /
  // stock_movements_daily / stock_movements_wms_daily ของ TSS บวกคอลัมน์ company · แยกตารางโดยตั้งใจ ไม่ให้ไปปนกับ
  // ผู้อ่านตารางของ TSS ที่ไม่กรอง company (ดู EXTRA_STOCK_COMPANIES ใน jobs/importFromExpress.js)
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_stock (
      company      TEXT NOT NULL,
      sku          TEXT NOT NULL,
      warehouse    TEXT NOT NULL,
      qty          REAL NOT NULL DEFAULT 0,
      unit         TEXT NOT NULL DEFAULT 'กก.',
      last_updated TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (company, sku, warehouse)
    );
    CREATE TABLE IF NOT EXISTS company_stock_movements_daily (
      company          TEXT NOT NULL,
      sku              TEXT NOT NULL,
      warehouse        TEXT NOT NULL,
      day              TEXT NOT NULL,
      received_qty     REAL NOT NULL DEFAULT 0,
      sold_qty         REAL NOT NULL DEFAULT 0,
      converted_qty    REAL NOT NULL DEFAULT 0,
      transferred_qty  REAL NOT NULL DEFAULT 0,
      other_qty        REAL NOT NULL DEFAULT 0,
      pm_qty           REAL NOT NULL DEFAULT 0,
      wms_received_qty REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (company, sku, warehouse, day)
    );
    CREATE INDEX IF NOT EXISTS idx_company_stock_mov_day ON company_stock_movements_daily(company, day);
    CREATE TABLE IF NOT EXISTS company_stock_movements_wms_daily (
      company           TEXT NOT NULL,
      sku               TEXT NOT NULL,
      day               TEXT NOT NULL,
      received_qty      REAL NOT NULL DEFAULT 0,
      general_sale_qty  REAL NOT NULL DEFAULT 0,
      consi_qty         REAL NOT NULL DEFAULT 0,
      transfer_qty      REAL NOT NULL DEFAULT 0,
      converted_qty     REAL NOT NULL DEFAULT 0,
      reserved_qty      REAL NOT NULL DEFAULT 0,
      return_qty        REAL NOT NULL DEFAULT 0,
      writeoff_qty      REAL NOT NULL DEFAULT 0,
      received_value    REAL NOT NULL DEFAULT 0,
      dispatched_qty    REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (company, sku, day)
    );
    CREATE INDEX IF NOT EXISTS idx_company_stock_mov_wms_day ON company_stock_movements_wms_daily(company, day);
  `);

  // sc_users.slm_codes (2026-09-28): รหัสพนักงานขายใน Express (SLMCOD เช่น 101,110-1) ที่ผูกกับผู้ใช้ — คั่นด้วย ,
  // เดิม slm_id เก็บชื่อบัญชี (piyaporn ฯลฯ) ซึ่งไม่ตรงกับรหัสในข้อมูลขาย จึงกรองยอดของเซลส์ไม่ได้
  addColumnIfMissing(db, 'sc_users', 'slm_codes', 'slm_codes TEXT');

  // เป้าการขายรายพนักงานขาย × เดือน (2026-09-30) — routes/salesTargets.js
  db.exec('CREATE TABLE IF NOT EXISTS sales_targets (slm_code TEXT NOT NULL, ym TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, updated_by TEXT, updated_at TEXT, PRIMARY KEY (slm_code, ym))');
  // custreg_subs.billing_json (2026-09-30): ที่อยู่วางบิล + กฎวันรับวางบิล (หลายกฎ) ของคำขอลงทะเบียนลูกค้า
  addColumnIfMissing(db, 'custreg_subs', 'billing_json', 'billing_json TEXT');
  // invoice_sales_monthly: จำนวน/มูลค่าใบลดหนี้ (CN) + VAT + ยอดรวม VAT (2026-09-30, Sales Overview)
  addColumnIfMissing(db, 'invoice_sales_monthly', 'cn_count', 'cn_count INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'invoice_sales_monthly', 'cn_amount', 'cn_amount REAL NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'invoice_sales_monthly', 'vat_amount', 'vat_amount REAL NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'invoice_sales_monthly', 'gross_amount', 'gross_amount REAL NOT NULL DEFAULT 0');
  // VAT ของใบลดหนี้ (ค่าบวก) — แยก ขายได้/CN แบบรวม VAT ใน Sales Overview
  addColumnIfMissing(db, 'invoice_sales_monthly', 'cn_vat', 'cn_vat REAL NOT NULL DEFAULT 0');
  // ยกเลิกใบเคาะ/ใบโปร (2026-09-30): คำขอที่รออยู่ / ประวัติคำขอ / SKU ที่ยกเลิกแล้ว (ยกเลิกทั้งใบ = status 'cancelled')
  addColumnIfMissing(db, 'promo_draft_headers', 'cancel_request_json', 'cancel_request_json TEXT');
  addColumnIfMissing(db, 'promo_draft_headers', 'cancel_history_json', 'cancel_history_json TEXT');
  addColumnIfMissing(db, 'promo_draft_headers', 'cancelled_skus_json', 'cancelled_skus_json TEXT');
  // ประวัติการดำเนินการของเอกสาร (2026-09-30) — เขียนโดย server เท่านั้น (lib/promoLog.js)
  db.exec(`
    CREATE TABLE IF NOT EXISTS promo_draft_logs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_no    TEXT NOT NULL,
      action      TEXT NOT NULL,
      uid         TEXT,
      name        TEXT,
      detail_json TEXT,
      ts          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_promo_draft_logs_draft ON promo_draft_logs(draft_no, ts);
  `);

  // หมวดลูกค้าสำหรับผู้บริหาร (2026-10-03) — ดู server/lib/execChannel.js · source 'manual' = คนตั้ง, 'auto' = ระบบเดา
  addColumnIfMissing(db, 'customer_profiles', 'exec_channel', 'exec_channel TEXT');
  addColumnIfMissing(db, 'customer_profiles', 'exec_channel_source', 'exec_channel_source TEXT');
  // ยอดขายรายสินค้าต่อลูกค้า × เดือน จาก STCRD (2026-10-03) — invoice_sales_monthly (ARTRN) ไม่มีมิติสินค้า และ
  // invoice_lines ไม่มีรหัสลูกค้า จึงคำนวณ KG ต่อลูกค้าใน Dashboard ไม่ได้ · qty = จำนวนตามหน่วยขาย (unit_code),
  // qty_base = qty × TFACTOR (หน่วยสต็อก) — KG คิดตอน query จาก skus.weight_per_unit ของ WMS (routes/dashboardExec.js)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sales_lines_monthly (
      company    TEXT NOT NULL,
      ym         TEXT NOT NULL,
      cust_code  TEXT NOT NULL,
      slm_code   TEXT NOT NULL DEFAULT '',
      sku        TEXT NOT NULL,
      unit_code  TEXT NOT NULL DEFAULT '',
      qty        REAL NOT NULL DEFAULT 0,
      qty_base   REAL NOT NULL DEFAULT 0,
      amount     REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (company, ym, cust_code, slm_code, sku, unit_code)
    );
    CREATE INDEX IF NOT EXISTS idx_sales_lines_monthly_ym ON sales_lines_monthly(ym, company);
    CREATE INDEX IF NOT EXISTS idx_sales_lines_monthly_cust ON sales_lines_monthly(cust_code);
    CREATE TABLE IF NOT EXISTS sync_file_state (
      source     TEXT PRIMARY KEY,
      mtime_ms   REAL,
      synced_at  TEXT
    );
  `);

  // Bplus ของโรงงาน (2026-10-05) — jobs/importFromBplus.js · ลูกค้าแยกจาก customers (ตาราง mirror ของ Express)
  // รหัสลูกค้า Bplus ใช้ชุดเดียวกับ Express (เช่น 30-NW-1001) จึงใช้ customer_profiles ร่วมกันได้ ตารางนี้เก็บแค่ชื่อ/ธง
  db.exec(`
    CREATE TABLE IF NOT EXISTS bplus_customers (
      code            TEXT PRIMARY KEY,
      name            TEXT,
      bp_slm_code     TEXT,
      is_intercompany INTEGER NOT NULL DEFAULT 0,
      has_export      INTEGER NOT NULL DEFAULT 0,
      updated_at      TEXT
    );
    CREATE TABLE IF NOT EXISTS bplus_skus (
      code       TEXT PRIMARY KEY,
      name       TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS bplus_salesman_map (
      bp_code    TEXT PRIMARY KEY,
      bp_name    TEXT,
      slm_code   TEXT,
      updated_by TEXT,
      updated_at TEXT
    );
  `);

  // ของตัวอย่าง แยก สินค้าเดิม / สินค้าใหม่ (2026-10-05) — คำขอเดิมทั้งหมดเป็น 'existing'
  // doc_no = เลขที่เอกสาร SE/SN<พ.ศ.>-<เดือน>-<ลำดับ> ออกโดย server ตอนส่งคำขอ (routes/sampleRequests.js)
  // new_info = ส่วนหัวของคำขอสินค้าใหม่ (กลุ่มลูกค้า, GP เป้าหมาย, ค่าใช้จ่ายอื่นๆ) · rd_* = ขั้น R&D ของสินค้าใหม่
  addColumnIfMissing(db, 'sample_requests', 'req_type', "req_type TEXT NOT NULL DEFAULT 'existing'");
  addColumnIfMissing(db, 'sample_requests', 'doc_no', 'doc_no TEXT');
  addColumnIfMissing(db, 'sample_requests', 'new_info', 'new_info TEXT');
  addColumnIfMissing(db, 'sample_requests', 'rd_accepted_by', 'rd_accepted_by TEXT');
  addColumnIfMissing(db, 'sample_requests', 'rd_accepted_at', 'rd_accepted_at TEXT');
  addColumnIfMissing(db, 'sample_requests', 'rd_done_by', 'rd_done_by TEXT');
  addColumnIfMissing(db, 'sample_requests', 'rd_done_at', 'rd_done_at TEXT');
  addColumnIfMissing(db, 'sample_requests', 'rd_note', 'rd_note TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sample_requests_doc_no ON sample_requests(doc_no) WHERE doc_no IS NOT NULL;
    -- ไฟล์แนบของคำขอตัวอย่าง (รูป/สเปค) — โครงเดียวกับ promo_draft_attachments
    CREATE TABLE IF NOT EXISTS sample_request_attachments (
      id          TEXT PRIMARY KEY,
      request_id  TEXT NOT NULL,
      filename    TEXT NOT NULL,
      mime_type   TEXT NOT NULL,
      content     BLOB NOT NULL,
      note        TEXT,
      uploaded_by TEXT,
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sra_request ON sample_request_attachments(request_id);
  `);

  // ยอดขายรายสาขาห้องจาก "ห้อง SKU" ใน Express (2026-10-07) — jobs/importChainRooms.js · ไม่รวมยอดบริษัท ใช้แทนยอด DC
  // ในมุมมองราย Sales เท่านั้น (lib/chainSales.js) · raw_slm = SLMCOD ในห้อง SKU (มักเป็นชื่อคน ใช้อ้างอิงเท่านั้น)
  db.exec(`
    CREATE TABLE IF NOT EXISTS chain_sales_monthly (
      chain TEXT NOT NULL, ym TEXT NOT NULL, cust_code TEXT NOT NULL, raw_slm TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0, invoice_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chain, ym, cust_code, raw_slm)
    );
    CREATE INDEX IF NOT EXISTS idx_chain_sales_monthly_ym ON chain_sales_monthly(ym);
    CREATE TABLE IF NOT EXISTS chain_sales_daily (
      chain TEXT NOT NULL, d TEXT NOT NULL, cust_code TEXT NOT NULL, raw_slm TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0, invoice_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chain, d, cust_code, raw_slm)
    );
    CREATE INDEX IF NOT EXISTS idx_chain_sales_daily_d ON chain_sales_daily(d);
    CREATE TABLE IF NOT EXISTS chain_customers (
      code TEXT PRIMARY KEY, chain TEXT NOT NULL, name TEXT, raw_slm TEXT, updated_at TEXT
    );
  `);
  // ใบกำกับ + รายการสินค้าของห้อง SKU (2026-12-08, ผู้ใช้แจ้ง "บางคนมียอดแต่กดดูใบกำกับไม่แสดง") — สาขาห้างที่ใช้ยอดห้องแทน DC
  // มียอดจาก chain_sales_* แต่ไม่มีใบใน invoice_lines (ใบจริงออกที่รหัส DC) → เก็บ ARTRN/STCRD ของห้องตั้งแต่ 2025
  // amount = NETVAL (ก่อน VAT, ลดหนี้ติดลบ — เท่ากับ chain_sales_*) · total = NETAMT (รวม VAT) · ใช้ใน routes/invoiceDetail.js
  db.exec(`
    CREATE TABLE IF NOT EXISTS chain_invoices (
      chain TEXT NOT NULL, doc_num TEXT NOT NULL, doc_date TEXT NOT NULL, cust_code TEXT NOT NULL, rectyp TEXT,
      amount REAL NOT NULL DEFAULT 0, total REAL,
      PRIMARY KEY (chain, doc_num)
    );
    CREATE INDEX IF NOT EXISTS idx_chain_invoices_cust ON chain_invoices(cust_code, doc_date);
    CREATE TABLE IF NOT EXISTS chain_invoice_lines (
      chain TEXT NOT NULL, doc_num TEXT NOT NULL, seq_num TEXT, sku TEXT NOT NULL, sku_name TEXT,
      qty REAL NOT NULL DEFAULT 0, unit_code TEXT, line_value REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_chain_invoice_lines_doc ON chain_invoice_lines(chain, doc_num);
  `);

  // รหัสพนักงานขายใน Bplus โรงงานของผู้ใช้ (2026-10-07) — "05,12" · นับเป็นรหัส Sales "BP-05" (lib/salesTeams.js codesOf)
  addColumnIfMissing(db, 'sc_users', 'bplus_codes', 'bplus_codes TEXT');

  // ใบเคาะโปรซ้อน (2026-10-06) — พักให้ Sales ยกเลิกโปรเก่าก่อนเดินขั้นถัดไป (lib/promoApproval.js holdPointHit)
  addColumnIfMissing(db, 'promo_draft_headers', 'overlap_hold_json', 'overlap_hold_json TEXT');

  // ยอดขายรายวัน (2026-10-06, Dashboard เลือกช่วงวันที่ได้) — คู่ขนานกับ invoice_sales_monthly / sales_lines_monthly
  // (สร้างจากรอบอ่านไฟล์เดียวกันใน importFromExpress.js / importFromBplus.js) · d = YYYY-MM-DD วันที่เอกสาร
  // ตารางรายเดือนยังเป็นแหล่งหลักของหน้าอื่นทั้งหมด — ตารางรายวันใช้เฉพาะเมื่อ Dashboard ขอช่วงแบบวันที่
  const hadDailyLines = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sales_lines_daily'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_sales_daily (
      company        TEXT NOT NULL,
      d              TEXT NOT NULL,
      cust_code      TEXT NOT NULL,
      slm_code       TEXT NOT NULL DEFAULT '',
      amount         REAL NOT NULL DEFAULT 0,
      invoice_count  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (company, d, cust_code, slm_code)
    );
    CREATE INDEX IF NOT EXISTS idx_invoice_sales_daily_d ON invoice_sales_daily(d, company);
    CREATE TABLE IF NOT EXISTS sales_lines_daily (
      company    TEXT NOT NULL,
      d          TEXT NOT NULL,
      cust_code  TEXT NOT NULL,
      slm_code   TEXT NOT NULL DEFAULT '',
      sku        TEXT NOT NULL,
      unit_code  TEXT NOT NULL DEFAULT '',
      qty        REAL NOT NULL DEFAULT 0,
      qty_base   REAL NOT NULL DEFAULT 0,
      amount     REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (company, d, cust_code, slm_code, sku, unit_code)
    );
    CREATE INDEX IF NOT EXISTS idx_sales_lines_daily_cust ON sales_lines_daily(cust_code, d);
  `);
  // ตารางรายวันเพิ่งสร้าง → ล้างสถานะไฟล์ STCRD / Bplus ให้รอบ sync ถัดไปอ่านใหม่ทั้งหมด (ปกติอ่านซ้ำเฉพาะเมื่อไฟล์เปลี่ยน)
  // ไม่งั้นแฟ้มปีเก่าที่ไม่เปลี่ยนแล้ว (TSS-67/68) จะไม่มีวันถูกเขียนลงตารางรายวัน · ARTRN อ่านใหม่ทุกรอบอยู่แล้ว
  if (!hadDailyLines) {
    try { db.exec("DELETE FROM sync_file_state WHERE source LIKE '%/STCRD.DBF' OR source = 'bplus/TGM'"); } catch (_) { /* ตารางยังไม่มี = ยังไม่เคย sync */ }
  }

  require('./customerProfileRollups').migrateCustomerProfileRollups(db);

  // ประเภทธุรกิจลูกค้า (2026-10-07) — ดู server/lib/businessType.js · source 'manual' = คนตั้ง, 'auto' = ระบบเดา
  addColumnIfMissing(db, 'customer_profiles', 'business_type', 'business_type TEXT');
  // ชื่อสาขาจากที่อยู่ ARMAS (2026-10-12) — jobs/importFromExpress.js branchFromArmas
  addColumnIfMissing(db, 'customers', 'addr_branch', 'addr_branch TEXT');
  addColumnIfMissing(db, 'customer_profiles', 'business_type_source', 'business_type_source TEXT');
  // ตัด FK customers ออก (ลูกค้า Bplus บันทึกกลุ่มได้) + จัดกลุ่มลูกค้าที่ยังไม่ระบุ + เดาประเภทธุรกิจครั้งแรก
  require('./customerProfilesV2').migrateCustomerProfilesV2(db);
  // กลุ่มลูกค้าฝั่ง Sales (2026-10-12) — แยกจากของผู้บริหาร (corporate/category/exec_channel)
  addColumnIfMissing(db, 'customer_profiles', 'sales_category', 'sales_category TEXT');
  // เลขาสร้างใบเคาะแทน (2026-10-12) — created_by = เจ้าของ (Sales) · created_by_actual = ผู้กดสร้างจริง (เลขา)
  addColumnIfMissing(db, 'promo_draft_headers', 'created_by_actual', 'created_by_actual TEXT');
  // ใบกำกับรายเอกสารจาก Bplus โรงงาน (2026-10-12) — jobs/importFromBplus.js · ใช้ใน /api/invoice_detail (Sales Overview)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bplus_invoices (
      doc_key TEXT PRIMARY KEY, doc_num TEXT, doc_date TEXT, cust_code TEXT, slm_code TEXT, company TEXT, doc_code TEXT,
      is_cn INTEGER NOT NULL DEFAULT 0, amount REAL NOT NULL DEFAULT 0, vat_amount REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_bplus_invoices_cust ON bplus_invoices(cust_code, doc_date);
    CREATE TABLE IF NOT EXISTS bplus_invoice_lines (
      doc_key TEXT NOT NULL, sku TEXT, unit_code TEXT, qty REAL NOT NULL DEFAULT 0, amount REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_bplus_invoice_lines_doc ON bplus_invoice_lines(doc_key);
  `);
  addColumnIfMissing(db, 'customer_profiles', 'sales_group', 'sales_group TEXT');
  addColumnIfMissing(db, 'customer_profiles', 'sales_group_by', 'sales_group_by TEXT');
  require('./customerProfilesV2').applySalesGroups20261012(db);
  require('./customerProfilesV2').applySalesGroupsFix20261014(db);
  require('./customerProfilesV2').applyMinorGroup20261014(db);
  require('./customerProfilesV2').applySalesCategoryFill20261014(db);
  require('./customerProfilesV2').applyMinorSalesGroup20261014(db);
  require('./customerProfilesV2').applySalesCategoryGroup20261014(db);
  require('./customerProfilesV2').applySalesCategoryManual20261014(db);
  require('./customerProfilesV2').applySalesCategoryFill2_20261014(db);
  require('./customerProfilesV2').applySalesGroupsFix20261019(db);
  // หัวใบกำกับย้อนหลัง (2026-10-19) — jobs/importFromExpress.js syncInvoices เติมตั้งแต่ 2024-01 (invoices เก็บแค่ 90 วันให้ tgm-wms)
  // v_invoice_heads = invoices (ล่าสุด, มาก่อน) + invoice_heads ที่ไม่ซ้ำ → routes/invoiceDetail.js ใช้ JOIN กับ invoice_lines
  db.exec(`CREATE TABLE IF NOT EXISTS invoice_heads (
    doc_num TEXT PRIMARY KEY, doc_date TEXT NOT NULL, cust_code TEXT, slm_code TEXT, so_num TEXT, total REAL, rectyp TEXT)`);
  // company (2026-10-20, code review): ลบหัวใบที่ยกเลิกใน Express ได้เฉพาะบริษัทที่อ่าน ARTRN สำเร็จรอบนั้น (jobs/importFromExpress.js)
  if (!db.prepare('PRAGMA table_info(invoice_heads)').all().some(c => c.name === 'company')) db.exec('ALTER TABLE invoice_heads ADD COLUMN company TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoice_heads_date ON invoice_heads(doc_date)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoice_heads_cust ON invoice_heads(cust_code, doc_date)');
  db.exec('DROP VIEW IF EXISTS v_invoice_heads'); // สร้างใหม่ทุกครั้ง ให้นิยามล่าสุดถึงฐานข้อมูลที่ deploy แล้ว (code review)
  // slm_code = เจ้าของยอดที่กำหนดรายลูกค้า (sales_slm_override, 2026-10-20 — lib/slmOverride.js) ไม่มี = รหัสในใบ
  // ตาราง invoices เองไม่แตะ (tgm-wms ใช้รหัสในใบจริง) — view นี้ใช้เฉพาะหน้ายอดขาย (routes/invoiceDetail.js)
  db.exec(`CREATE TABLE IF NOT EXISTS sales_slm_override (
    cust_code TEXT PRIMARY KEY, slm_code TEXT NOT NULL, note TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
  // ประวัติเจ้าของลูกค้า (2026-12-11, lib/custOwnerHistory.js) — ใบไม่มีรหัส Sales = เจ้าของ ณ วันที่ออกใบ
  require('../lib/custOwnerHistory').ensureTable(db);
  const { ownerAtSql } = require('../lib/custOwnerHistory');
  const headSlm = (a) => `COALESCE((SELECT o.slm_code FROM sales_slm_override o WHERE o.cust_code = ${a}.cust_code),
      CASE WHEN COALESCE(TRIM(${a}.slm_code), '') IN ('', '(none)') THEN ${ownerAtSql(`${a}.cust_code`, `${a}.doc_date`)} END, ${a}.slm_code)`;
  // (subquery ต่อแถวแทนการห่อ UNION ALL ด้วย JOIN — ให้เงื่อนไขวันที่ยังกดลงไปใช้ index ของแต่ละตารางได้)
  db.exec(`CREATE VIEW v_invoice_heads AS
    SELECT v.doc_num, v.doc_date, v.cust_code, ${headSlm('v')} AS slm_code,
      v.so_num, v.total, v.rectyp FROM invoices v
    UNION ALL
    SELECT h.doc_num, h.doc_date, h.cust_code, ${headSlm('h')} AS slm_code,
      h.so_num, h.total, h.rectyp FROM invoice_heads h
    WHERE NOT EXISTS (SELECT 1 FROM invoices i WHERE i.doc_num = h.doc_num)`);

  // รายการสินค้าจริงของใบสรุปยอด Bplus รหัส 0000 (2026-10-14) — Bplus บันทึกใบ Makro (A M) / EA เป็นบรรทัดเดียว
  // "ยอดขายสินค้ารหัส TG" ไม่มีสินค้า แต่ Express โฟลเดอร์ TGM (STCRD เอกสาร AM/EA) มีรายการสินค้าของบิลชุดเดียวกัน
  // ใช้คำนวณ KG เท่านั้น — ไม่นับเป็นยอดขาย (ยอดขายยังมาจาก Bplus ตาม yearSources) · importFromExpress.syncTgmDetailLines
  db.exec(`
    CREATE TABLE IF NOT EXISTS tgm_detail_lines_daily (
      d          TEXT NOT NULL,
      cust_code  TEXT NOT NULL,
      sku        TEXT NOT NULL,
      unit_code  TEXT NOT NULL DEFAULT '',
      qty        REAL NOT NULL DEFAULT 0,
      qty_base   REAL NOT NULL DEFAULT 0,
      amount     REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (d, cust_code, sku, unit_code)
    );
    CREATE INDEX IF NOT EXISTS idx_tgm_detail_lines_cust ON tgm_detail_lines_daily(cust_code, d);
  `);

  // ใบเสนอราคา รอบ 1 (2026-10-07) — ราคากลางฐาน A–G + ประวัติการแก้ (คำอธิบายเต็มดู schema.sql)
  db.exec(`
    CREATE TABLE IF NOT EXISTS price_tiers (
      code TEXT PRIMARY KEY, name_th TEXT, name_en TEXT, unit TEXT,
      price_a REAL, price_b REAL, price_c REAL, price_d REAL, price_e REAL, price_f REAL, price_g REAL,
      is_active INTEGER NOT NULL DEFAULT 1, note TEXT, updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS price_tier_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, field TEXT NOT NULL,
      old_value TEXT, new_value TEXT, source TEXT NOT NULL, batch_id TEXT, by_uid TEXT,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_price_tier_logs_code ON price_tier_logs(code, at);
  `);
  // ฐานราคาต่ำสุดที่ผู้ใช้เสนอเองได้โดยไม่ต้องขออนุมัติ (2026-10-07, ผู้ใช้ยืนยัน: ปกติ Sales ใช้ได้ E F G
  // แต่บางคนเริ่มที่ D ได้ — ตั้งรายคน) · ต่ำกว่าฐานนี้ = ใบเสนอราคาต้องขออนุมัติ (ใช้ในรอบ 3)
  addColumnIfMissing(db, 'sc_users', 'min_price_tier', "min_price_tier TEXT NOT NULL DEFAULT 'E'");
  // ใบเสนอราคา รอบ 2 (2026-10-08) — หัวเอกสาร / บรรทัดสินค้า / log (คำอธิบายเต็มดู schema.sql)
  db.exec(`
    CREATE TABLE IF NOT EXISTS quotation_headers (
      id TEXT PRIMARY KEY, doc_no TEXT UNIQUE, doc_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
      customer_code TEXT, customer_name TEXT NOT NULL, attn TEXT, tel TEXT, email TEXT,
      price_tier TEXT NOT NULL, sales_name TEXT, from_text TEXT, remarks_json TEXT, signer_json TEXT, note TEXT,
      created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      issued_at TEXT, cancelled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS quotation_lines (
      header_id TEXT NOT NULL, seq INTEGER NOT NULL, product_code TEXT NOT NULL,
      name_th TEXT, name_en TEXT, unit TEXT, base_price REAL, quoted_price REAL NOT NULL,
      price_source TEXT NOT NULL DEFAULT 'tier', tier_used TEXT, needs_approval INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (header_id, seq)
    );
    CREATE TABLE IF NOT EXISTS quotation_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, header_id TEXT NOT NULL, action TEXT NOT NULL, detail TEXT,
      by_uid TEXT, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_quotation_headers_by ON quotation_headers(created_by, doc_date);
    CREATE INDEX IF NOT EXISTS idx_quotation_logs_h ON quotation_logs(header_id, at);
  `);
  // ใบเสนอราคา รอบ 3 (2026-10-09): ขออนุมัติราคาต่ำกว่าสิทธิ์ + ราคาพิเศษประจำลูกค้า (ดู schema.sql / routes/quotationHeaders.js)
  addColumnIfMissing(db, 'quotation_headers', 'approver_uid', 'approver_uid TEXT');
  addColumnIfMissing(db, 'quotation_headers', 'submitted_at', 'submitted_at TEXT');
  addColumnIfMissing(db, 'quotation_headers', 'approved_by', 'approved_by TEXT');
  addColumnIfMissing(db, 'quotation_headers', 'approved_at', 'approved_at TEXT');
  addColumnIfMissing(db, 'quotation_headers', 'reject_reason', 'reject_reason TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_special_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT, cust_key TEXT NOT NULL, customer_code TEXT, customer_name TEXT,
      product_code TEXT NOT NULL, price REAL NOT NULL, source_quotation_id TEXT, approved_by TEXT, approved_at TEXT,
      is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (cust_key, product_code)
    );
  `);

  // conversion_doc_lines (2026-10-08): เอกสารแปลงสินค้า FF จาก STCRD รายบรรทัด — tgm-wms ใช้ตรวจเลข FF
  // ในใบสั่งแปลง (มีจริงไหม / จำนวนตรงไหม) · direction: out = วัตถุดิบ, in = ผลผลิต · เขียนใหม่ทุกรอบ sync
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversion_doc_lines (
      doc_num    TEXT NOT NULL,
      seq_num    TEXT NOT NULL DEFAULT '',
      doc_date   TEXT,
      sku        TEXT NOT NULL,
      sku_name   TEXT,
      warehouse  TEXT NOT NULL DEFAULT '',
      direction  TEXT NOT NULL,
      qty        REAL NOT NULL DEFAULT 0,
      unit_code  TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (doc_num, seq_num, sku, warehouse, direction)
    );
    CREATE INDEX IF NOT EXISTS idx_conversion_doc_lines_doc ON conversion_doc_lines(doc_num);
  `);

  // ทุนสินค้า + ราคาหมูหน้าฟาร์ม (2026-10-22, พิจารณาอนุมัติโปร เฟส 1) — routes/promoCosts.js · lib/promoCost.js
  // sku_costs: ทุนต่อหน่วยขาย (ex-VAT) รายเดือนจากไฟล์ Excel ฝ่ายต้นทุน · pork_pct = สัดส่วนเนื้อหมูในทุน (0–1, ว่าง = ยังไม่รู้)
  // pig_prices: ราคาหมูหน้าฟาร์ม บาท/กก. รายเดือน แยก actual / forecast · promo_eval_settings: เกณฑ์ G1–G5 + พารามิเตอร์ baseline
  db.exec(`
    CREATE TABLE IF NOT EXISTS sku_costs (
      sku        TEXT NOT NULL,
      month      TEXT NOT NULL,
      cost       REAL NOT NULL,
      unit       TEXT,
      pork_pct   REAL,
      upload_id  TEXT,
      updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (sku, month)
    );
    CREATE TABLE IF NOT EXISTS sku_cost_uploads (
      id          TEXT PRIMARY KEY,
      file_name   TEXT,
      month       TEXT NOT NULL,
      created     INTEGER NOT NULL DEFAULT 0,
      updated     INTEGER NOT NULL DEFAULT 0,
      uploaded_by TEXT,
      uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS sku_cost_logs (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      sku       TEXT NOT NULL,
      month     TEXT NOT NULL,
      field     TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      upload_id TEXT,
      by_uid    TEXT,
      at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sku_cost_logs_sku ON sku_cost_logs(sku, month);
    CREATE TABLE IF NOT EXISTS pig_prices (
      month        TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('actual', 'forecast')),
      price_per_kg REAL NOT NULL,
      note         TEXT,
      updated_by   TEXT,
      updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (month, kind)
    );
    CREATE TABLE IF NOT EXISTS pig_price_logs (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      month     TEXT NOT NULL,
      kind      TEXT NOT NULL,
      old_value REAL,
      new_value REAL,
      by_uid    TEXT,
      at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS promo_eval_settings (
      key        TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    -- เฟส 2 (2026-10-27, lib/promoEval.js): ผลวิเคราะห์ ณ ตอนส่งอนุมัติแต่ละรอบ
    CREATE TABLE IF NOT EXISTS promo_eval_snapshots (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_no     TEXT NOT NULL,
      created_by   TEXT,
      created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_promo_eval_snapshots_draft ON promo_eval_snapshots(draft_no, id);
  `);

  // ทุน 3 ช่องจากไฟล์ Master SKU + สิทธิ์เห็นทุน/กำไรรายคน (2026-11-16) — routes/costRounds.js · lib/skuCost.js
  // sku_cost_rounds: ทุน "ต่อหน่วยนับในไฟล์" (ช่อง D เช่น แพ็คx500 = ต่อแพ็ค ไม่ใช่ต่อกก. แม้หัวคอลัมน์จะเขียนว่าต่อกก.)
  //   cost_base = ช่อง F ขั้นต้น DL+OH · cost_depr = ช่อง G รวมค่าเสื่อม · cost_total = ช่อง H ทุนรวม (ใช้คิดกำไรหลัก)
  //   eff_date = วันที่เริ่มมีผล (ผู้ใช้ยืนยัน 2026-11-13: ไฟล์มาเป็นรอบสัปดาห์ ยอดขายแต่ละวันใช้ทุนล่าสุดที่มีผล ณ วันนั้น)
  //   เก็บเฉพาะแถวที่ค่าเปลี่ยนจากรอบที่มีผลอยู่ — SKU ที่ไม่อยู่ในไฟล์รอบใหม่ใช้ทุนรอบก่อนต่อไป
  //   suspect = 1: ทุนรวมต่ำกว่าครึ่งของทุนเก่า (ช่อง E) น่าจะยังไม่รวมวัตถุดิบ — นำเข้าได้แต่ติดป้ายรอยืนยัน
  // แยกจาก sku_costs (ทุนรายเดือนของงานพิจารณาโปร) โดยตั้งใจ — งานโปรยังอ่าน sku_costs ตามเดิม ไม่ถูกกระทบ
  db.exec(`
    CREATE TABLE IF NOT EXISTS sku_cost_rounds (
      sku           TEXT NOT NULL,
      eff_date      TEXT NOT NULL,
      cost_base     REAL,
      cost_depr     REAL,
      cost_total    REAL NOT NULL,
      unit          TEXT,
      unit_raw      TEXT,
      unit_grams    REAL,
      product_group TEXT,
      std_group     TEXT,
      status        TEXT,
      suspect       INTEGER NOT NULL DEFAULT 0,
      upload_id     TEXT,
      updated_by    TEXT,
      updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (sku, eff_date)
    );
    CREATE TABLE IF NOT EXISTS sku_cost_round_uploads (
      id          TEXT PRIMARY KEY,
      file_name   TEXT,
      eff_date    TEXT NOT NULL,
      rm_label    TEXT,
      created     INTEGER NOT NULL DEFAULT 0,
      updated     INTEGER NOT NULL DEFAULT 0,
      unchanged   INTEGER NOT NULL DEFAULT 0,
      held        INTEGER NOT NULL DEFAULT 0,
      uploaded_by TEXT,
      uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS sku_cost_round_logs (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      sku       TEXT NOT NULL,
      eff_date  TEXT NOT NULL,
      field     TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      upload_id TEXT,
      by_uid    TEXT,
      at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sku_cost_round_logs_sku ON sku_cost_round_logs(sku, eff_date);
  `);
  // สิทธิ์เห็นทุน/อัตรากำไร (ผู้ใช้ยืนยัน 2026-11-13: ติ๊กรายคนในหน้าจัดการผู้ใช้ · superadmin เห็นเสมอ) — ดู lib/skuCost.js canSeeCost
  addColumnIfMissing(db, 'sc_users', 'can_see_cost', 'can_see_cost INTEGER NOT NULL DEFAULT 0');

  // กำหนด Sales เจ้าของยอดรายลูกค้า (2026-10-20, lib/slmOverride.js) — ตั้งต้น: Tops เซ็นทรัล ฟู้ด รีเทล 30-LC-0013/0014
  // ใบออกในชื่อคุณปู (106) แต่ผู้ใช้สั่งย้ายไปเป็นของ 207 (ห้าง-เมย์) · INSERT OR IGNORE = ไม่ทับค่าที่แก้ภายหลัง
  // (ตารางสร้างไว้แล้วก่อน v_invoice_heads ด้านบน)
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261020_slm_override_tops_lc'").get()) {
    const ins = db.prepare('INSERT OR IGNORE INTO sales_slm_override (cust_code, slm_code, note) VALUES (?, ?, ?)');
    for (const c of ['30-LC-0013', '30-LC-0014']) ins.run(c, '207', 'Tops เซ็นทรัล ฟู้ด รีเทล — ย้ายจากคุณปู (106) ไป 207 ตามที่ผู้ใช้สั่ง 2026-10-20');
    db.prepare("INSERT INTO app_migrations(id) VALUES ('20261020_slm_override_tops_lc')").run();
  }
  // ลูกค้าส่งออก (Bplus โรงงาน TGM) ทั้งหมดเป็นของคุณอุ้ม 114 (2026-10-22, ผู้ใช้สั่ง — ไฟล์ "ยอดขายลูกค้าต่างประเทศ เดือน 1-9.69
  // ส่ง 08.10.69.xlsx") · ใน Bplus ส่วนใหญ่อยู่ใต้ "0 ขายเอง" (BP-0) บางตัวใต้ 05/06 จุฑารัตน์ · ม.ค.–ก.ย. 69 รวม 70.48 ล้าน
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261022_slm_override_export_oum'").get()) {
    const ins = db.prepare('INSERT OR IGNORE INTO sales_slm_override (cust_code, slm_code, note) VALUES (?, ?, ?)');
    for (const c of ['TOA-01-QC', 'LSH-01-PC', 'NE-01-QC', 'REX-01-QC', 'PAN-01-QC', 'CNC-01-QC', 'PIT-01-QC', 'SAN',
      'PNP-01-PC', 'PIT-01-PC', 'CNC-01-PC', 'KCG-01-QC']) ins.run(c, '114', 'ลูกค้าส่งออก — เป็นของคุณอุ้ม (114) ตามที่ผู้ใช้สั่ง 2026-10-22');
    db.prepare("INSERT INTO app_migrations(id) VALUES ('20261022_slm_override_export_oum')").run();
  }
  // VILAVONG MANYKEO 01-KF-0002 (บิลไม่มี VAT) เป็นของคุณเป็ด 108 (2026-10-27, ผู้ใช้ยืนยันตอนเทียบไฟล์ "ยอดกันยายน 69.xlsx")
  // ใบใน Express ลงรหัส 114 (คุณอุ้ม) ตั้งแต่ ก.พ. 2025 · ม.ค.–มิ.ย. 69 รวม 1.29 ล้าน
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261027_slm_override_vilavong_ped'").get()) {
    db.prepare('INSERT OR IGNORE INTO sales_slm_override (cust_code, slm_code, note) VALUES (?, ?, ?)')
      .run('01-KF-0002', '108', 'VILAVONG MANYKEO — เป็นของคุณเป็ด (108) ไม่ใช่ 114 ตามที่ผู้ใช้สั่ง 2026-10-27');
    db.prepare("INSERT INTO app_migrations(id) VALUES ('20261027_slm_override_vilavong_ped')").run();
  }
  // เจ้าของยอดรายสินค้า (2026-10-27, lib/slmOverride.js effectiveSlmSku) — Tops 30-LC-0013/0014 ทั้งลูกค้าเป็นของ 207
  // แต่สินค้าเบเกอรี่เป็นของคุณลักษณา 106 (ผู้ใช้สั่ง): 10008 แซนวิสแฮม TOPS (เบเกอรี่) + 20283-27 สโมคเบค่อน 6 นิ้ว
  // + TG0010 โรสต์แฮม 80ก. (สองตัวหลังขายให้ลูกค้ากลุ่มเบเกอรี่ด้วย) · ม.ค.–ก.ย. 69 รวมราว 0.21 ล้าน
  db.exec(`CREATE TABLE IF NOT EXISTS sales_slm_sku_override (
    cust_code TEXT NOT NULL, sku TEXT NOT NULL, slm_code TEXT NOT NULL, note TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (cust_code, sku))`);
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261027_slm_sku_override_tops_bakery'").get()) {
    const ins = db.prepare('INSERT OR IGNORE INTO sales_slm_sku_override (cust_code, sku, slm_code, note) VALUES (?, ?, ?, ?)');
    for (const c of ['30-LC-0013', '30-LC-0014']) {
      for (const sku of ['10008', '20283-27', 'TG0010']) ins.run(c, sku, '106', 'Tops LC — สินค้าเบเกอรี่เป็นของคุณลักษณา (106) ตามที่ผู้ใช้สั่ง 2026-10-27');
    }
    db.prepare("INSERT INTO app_migrations(id) VALUES ('20261027_slm_sku_override_tops_bakery')").run();
  }
  // ประวัติเบิกสินค้าตัวอย่าง/ชิม/แถม จาก Express (2026-11-05) — jobs/importSampleIssues.js, lib/sampleIssues.js, routes/sampleIssues.js
  // sample_issue_lines สร้างใหม่ทั้งปีทุกรอบที่ไฟล์เปลี่ยน · เจ้าของที่ผู้จัดการระบุ/ตารางจับคู่ผู้เบิกอยู่คนละตาราง (ไม่หายตอน sync)
  // เจ้าของจริง = ที่ผู้จัดการระบุ → ใบ LA: ตารางจับคู่ผู้เบิก → รหัสในใบ/อ่านจากหมายเหตุ (ดู v_sample_issue_lines)
  // คีย์ต้องมีคลัง (LOCCOD) — ใบเดียวกันอาจเบิกสินค้าเดียวกันจากหลายคลังในลำดับเดียวกัน (code review 2026-11-05)
  // ตารางรูปแบบเก่า (ไม่มี loc_code) สร้างใหม่ได้เลย: ข้อมูลดึงใหม่จาก Express ทั้งปีในรอบ sync ถัดไป
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sample_issue_lines'").get() && !columnExists(db, 'sample_issue_lines', 'loc_code')) {
    db.exec('DROP VIEW IF EXISTS v_sample_issue_lines; DROP TABLE sample_issue_lines;');
    try { db.prepare("DELETE FROM sync_file_state WHERE source LIKE '%#sample_issues'").run(); } catch { /* ยังไม่มีตาราง */ }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS sample_issue_lines (
      company TEXT NOT NULL, doc_num TEXT NOT NULL, seq TEXT NOT NULL, doc_date TEXT NOT NULL,
      prefix TEXT NOT NULL, kind TEXT NOT NULL, sku TEXT NOT NULL, loc_code TEXT NOT NULL DEFAULT '', sku_name TEXT, qty REAL NOT NULL DEFAULT 0, unit TEXT,
      cost_value REAL NOT NULL DEFAULT 0, sell_value REAL,
      cust_code TEXT NOT NULL DEFAULT '', cust_name TEXT, slm_code TEXT NOT NULL DEFAULT '', dept_code TEXT, remark TEXT,
      owner_src TEXT NOT NULL DEFAULT 'none',
      PRIMARY KEY (company, doc_num, seq, sku, loc_code)
    );
    CREATE INDEX IF NOT EXISTS idx_sample_issue_lines_date ON sample_issue_lines(doc_date);
    CREATE INDEX IF NOT EXISTS idx_sample_issue_lines_doc ON sample_issue_lines(doc_num);
    CREATE TABLE IF NOT EXISTS sample_person_slm_map (
      people_code TEXT PRIMARY KEY, slm_code TEXT NOT NULL, note TEXT, updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS sample_issue_owner_override (
      doc_num TEXT PRIMARY KEY, slm_code TEXT NOT NULL DEFAULT '', cust_name TEXT, note TEXT, updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    DROP VIEW IF EXISTS v_sample_issue_lines;
    CREATE VIEW v_sample_issue_lines AS
      SELECT l.*,
        COALESCE(NULLIF(o.slm_code, ''), CASE WHEN l.prefix = 'LA' THEN pm.slm_code END, NULLIF(l.slm_code, ''), '') AS owner_slm,
        CASE WHEN NULLIF(o.slm_code, '') IS NOT NULL THEN 'manual'
             WHEN l.prefix = 'LA' THEN CASE WHEN pm.slm_code IS NOT NULL THEN 'person' ELSE 'none' END
             ELSE l.owner_src END AS owner_from,
        COALESCE(NULLIF(o.cust_name, ''), l.cust_name) AS owner_cust_name
      FROM sample_issue_lines l
      LEFT JOIN sample_issue_owner_override o ON o.doc_num = l.doc_num
      LEFT JOIN sample_person_slm_map pm ON pm.people_code = l.cust_code;
  `);
  // รหัสลูกค้าในระบบที่จับได้จากหมายเหตุใบเบิก (2026-11-05, lib/sampleIssues.js matchCustomer) — ใช้จัดกลุ่ม/แสดงชื่อเท่านั้น
  // ไม่ใช้กำหนดสิทธิ์ (factSql ยังดู cust_code/owner_slm เดิม) · view ใช้ l.* จึงเห็นคอลัมน์นี้เอง
  addColumnIfMissing(db, 'sample_issue_lines', 'cust_match', "cust_match TEXT NOT NULL DEFAULT ''");
  // ผู้เบิกใบ LA (รหัสพนักงาน 01-IH-xxxx ใน TSS-NV) → รหัสเซลส์ จับคู่จากชื่อในบัญชีผู้ใช้ (2026-11-05) · แก้ต่อได้ในหน้า "รอระบุเจ้าของ"
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261105_sample_person_map'").get()) {
    const ins = db.prepare("INSERT OR IGNORE INTO sample_person_slm_map (people_code, slm_code, note, updated_by) VALUES (?, ?, ?, 'system')");
    for (const [code, slm, who] of [
      ['01-IH-0060', '106', 'ลักษณา'], ['01-IH-0038', '110-1', 'ธีระพล (ไกด์)'], ['01-IH-0097', '114', 'สรณ์ศจี (คุณอุ้ม)'],
      ['01-IH-0058', '105', 'สุนทรี (แด้)'], ['01-IH-0044', '103', 'ขนิษฐา (คุณฐา)'], ['01-IH-0096', '113', 'นภัสสร (เน)'],
      ['01-IH-0063', '107', 'เอกพงศ์ (แมน)'], ['01-IH-0056', '104', 'วีรวุฒิ (เอ้)'], ['01-IH-0095', '112', 'สรัลนุช (เซล)'],
      ['01-IH-0083', '202', 'ดวงใจ'], ['01-IH-0010', '108', 'ปรัชญา (คุณเป็ด)'], ['01-IH-0066', '111', 'ณุวภา (หลิน)'],
    ]) ins.run(code, slm, `จับคู่จากชื่อผู้ใช้ — ${who}`);
    db.prepare("INSERT INTO app_migrations(id) VALUES ('20261105_sample_person_map')").run();
  }
  require('./customerProfilesV2').applyMeatSupplyCounted20261104(db);
  require('./customerProfilesV2').applySalesCategoryFix20261105(db);
  require('./customerProfilesV2').applySalesGroupsPoo20261105(db);
  require('./customerProfilesV2').applyModernTrade20261106(db);
  require('./customerProfilesV2').applyWeeklyChainFix20261201(db);
  require('./customerProfilesV2').applyMasterGroups20261214(db);

  // สิทธิ์ดูยอดขาย = รหัสที่ติ๊กในหน้าจัดการผู้ใช้ (2026-12-07, ผู้ใช้สั่ง — lib/salesTeams.js scopeFor ไม่รวมรหัสลูกทีมเองแล้ว)
  // ติ๊กเพิ่มให้ตรงกับยอดที่แต่ละคนเห็นอยู่จริงก่อนเปลี่ยนกติกา (คำนวณจาก DB จริง 2026-12-07) + 110-2 ให้คุณเป็ดตามที่ผู้ใช้สั่ง
  // เพิ่มต่อท้ายเฉพาะรหัสที่ยังไม่มี ไม่ลบของเดิม
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261207_sales_view_ticks'").get()) {
    const MT = '202,03-,03-1,03-2,201,205,207,208,211,213,214,215,216,217,08,48';
    const STORE = '103,17,17-1,17-2,17-3,17-,110,110-1,110-2,113,30,30-,30-1,30-2,104,107,111,106,42,42-1,42-2,42-,112,105,40,40-1,40-2,40-,114';
    const add = [
      // uid, slm_codes ที่ต้องมี, bplus_codes ที่ต้องมี
      ['3172', STORE, 'K2,K3'],          // คุณเป็ด — ลูกทีมฝ่ายร้านค้า + คุณอุ้ม (ตามที่ตั้งไว้ในทีมขาย) + 110-2 ไกด์ 2
      ['4056', '08,48', ''],             // คุณแต้ว — ทีมห้างทั้งหมด (รหัสรองของคุณเตอร์ 08 / คุณต่าย 48)
      ['14', '48', ''],                  // คุณตุ๊กตา — ลูกทีม (คุณต่าย 48)
      ['4108', '211', ''],               // คุณเกษณี — ลูกทีม คุณอาร์ม
      ['2883', MT, ''], ['4081', MT, ''], ['1741', MT, ''], // ตั้งสิทธิ์ "ทั้งทีม" ทีมห้าง แต่ยังไม่ได้ติ๊กรหัส
    ];
    const get = db.prepare('SELECT slm_codes, bplus_codes FROM sc_users WHERE uid = ?');
    const set = db.prepare("UPDATE sc_users SET slm_codes = ?, bplus_codes = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE uid = ?");
    const merge = (cur, more) => { const l = String(cur || '').split(',').map(s => s.trim()).filter(Boolean); for (const c of String(more).split(',').map(s => s.trim()).filter(Boolean)) if (!l.includes(c)) l.push(c); return l.length ? l.join(',') : null; };
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [uid, codes, bp] of add) {
        const u = get.get(uid);
        if (u) set.run(merge(u.slm_codes, codes), merge(u.bplus_codes, bp), uid);
      }
      db.prepare("INSERT INTO app_migrations(id) VALUES ('20261207_sales_view_ticks')").run();
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  // บัญชีไกด์ 2 (3734-1, รหัส 110-2) เข้ารายชื่อลูกทีมของคุณเป็ด — ให้ตัวกรอง/แท็บรายเซลส์แสดงยอด 110-2 เป็นของไกด์ ไม่ใช่ของคุณเป็ด
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261207_ped_members_guide2'").get()) {
    const row = db.prepare("SELECT levels_json FROM approval_workflow_templates WHERE entity_type = 'sales_teams'").get();
    let cfg = null; try { cfg = row ? JSON.parse(row.levels_json) : null; } catch { cfg = null; }
    const s = cfg?.scopes?.['3172'];
    const hasGuide2 = db.prepare("SELECT 1 FROM sc_users WHERE uid = '3734-1'").get();
    if (s?.scope === 'members' && Array.isArray(s.members) && hasGuide2 && !s.members.includes('3734-1')) {
      s.members.push('3734-1');
      db.prepare("UPDATE approval_workflow_templates SET levels_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE entity_type = 'sales_teams'").run(JSON.stringify(cfg));
    }
    db.prepare("INSERT INTO app_migrations(id) VALUES ('20261207_ped_members_guide2')").run();
  }
  // ตรวจข้อมูลยอดขาย (2026-12-09, ผู้ใช้ตอบคำถามจากรอบตรวจ 2026-12-07):
  //   1. รหัส 154 (โอ๋ บิ๊กซี ~27 ล้าน/ปี ไม่มีผู้ใช้ผูก) → ติ๊กให้คุณต่าย (3575) — ไฟล์ MT นับยอดบิ๊กซีให้คุณต่ายอยู่แล้ว
  //   2. ยอดโรงงาน CP Axtra ใน Bplus "0 ขายเอง" (BP-0) ถึง พ.ค. 69 → ให้เป็นของรหัสที่รับลูกค้าต่อใน TSS (เม.ย.–พ.ค. 69)
  //      Makro 30-NW-1001/1002 → 201 · โลตัส 30-NU-* → 211 · Makro รายย่อย 30-NW-0015/0037/1100 → 208
  //      (ทั้งลูกค้า ทุกช่วงเวลา — ใบ TSS ของลูกค้าเหล่านี้อยู่ในรหัสนั้นอยู่แล้ว) · มีผลรอบ sync ถัดไป (lib/slmOverride.js)
  //   3. LA-30-0005 ไทยซอสเซส มีทซัพพลาย (Category Agent Domestic) → หมวด Dashboard ผู้บริหาร = Local Agent (manual)
  //   4. Category ว่าง → Modern Trade: 30-PD-0134 บิ๊กซี, BB-V2-0025 วิลล่า, UF-LD-0003 ยูเอฟเอ็ม (ไม่ทับค่าที่ตั้งไว้แล้ว)
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261209_sales_audit_answers'").get()) {
    const by = 'user-2026-12-09', now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const u = db.prepare("SELECT slm_codes FROM sc_users WHERE uid = '3575'").get();
      if (u) {
        const l = String(u.slm_codes || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!l.includes('154')) l.push('154');
        db.prepare("UPDATE sc_users SET slm_codes = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE uid = '3575'").run(l.join(','));
      }
      const ov = db.prepare('INSERT OR IGNORE INTO sales_slm_override (cust_code, slm_code, note) VALUES (?, ?, ?)');
      const note = 'CP Axtra — ยอดโรงงาน BP-0 ถึง พ.ค. 69 เป็นของรหัสที่รับลูกค้าต่อใน TSS (ผู้ใช้สั่ง 2026-12-09)';
      for (const [codes, slm] of [
        [['30-NW-1001', '30-NW-1002'], '201'],
        [['30-NU-0001', '30-NU-0002', '30-NU-0004', '30-NU-0005', '30-NU-0012'], '211'],
        [['30-NW-0015', '30-NW-0037', '30-NW-1100'], '208'],
      ]) for (const c of codes) ov.run(c, slm, note);
      const ensure = db.prepare(`INSERT INTO customer_profiles (code, name, edited_by, updated_at)
        VALUES (?, (SELECT name FROM customers WHERE code = ?), ?, ?) ON CONFLICT(code) DO NOTHING`);
      ensure.run('LA-30-0005', 'LA-30-0005', by, now);
      db.prepare("UPDATE customer_profiles SET exec_channel = 'local_agent', exec_channel_source = 'manual', edited_by = ?, updated_at = ? WHERE code = 'LA-30-0005'").run(by, now);
      const mt = db.prepare(`UPDATE customer_profiles SET sales_category = 'Modern Trade', edited_by = ?, updated_at = ?,
        name = COALESCE(NULLIF(name, ''), (SELECT c.name FROM customers c WHERE c.code = customer_profiles.code))
        WHERE code = ? AND COALESCE(TRIM(sales_category), '') = ''`);
      for (const c of ['30-PD-0134', 'BB-V2-0025', 'UF-LD-0003']) { ensure.run(c, c, by, now); mt.run(by, now, c); }
      db.prepare("INSERT INTO app_migrations(id) VALUES ('20261209_sales_audit_answers')").run();
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  // KCG-01-QC เคซีจี คอร์ปอเรชั่น (2026-12-09, ผู้ใช้ตอบ "เป็น local") — ลูกค้าในประเทศ ไม่ใช่ส่งออก: หมวด Dashboard ผู้บริหาร
  // = Local Agent แบบ manual (เดิมระบบเดาจากตัวท้าย -QC) · Category คง Food Industry · เจ้าของยอดคง 114 คุณอุ้ม แก้แค่หมายเหตุ
  if (!db.prepare("SELECT 1 FROM app_migrations WHERE id = '20261209_kcg_local'").get()) {
    const by = 'user-2026-12-09', now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO customer_profiles (code, name, edited_by, updated_at)
        VALUES ('KCG-01-QC', (SELECT name FROM customers WHERE code = 'KCG-01-QC'), ?, ?) ON CONFLICT(code) DO NOTHING`).run(by, now);
      db.prepare("UPDATE customer_profiles SET exec_channel = 'local_agent', exec_channel_source = 'manual', edited_by = ?, updated_at = ? WHERE code = 'KCG-01-QC'").run(by, now);
      db.prepare("UPDATE sales_slm_override SET note = 'เคซีจี — ลูกค้าในประเทศ (Local) ของคุณอุ้ม (114) · ผู้ใช้สั่ง 2026-10-22, แก้หมายเหตุ 2026-12-09' WHERE cust_code = 'KCG-01-QC'").run();
      db.prepare("INSERT INTO app_migrations(id) VALUES ('20261209_kcg_local')").run();
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  // หน้าสรุปการจอง (2026-12-08): view เดิมคืนสินค้าทุกตัวแม้ไม่มีการจอง — สร้างใหม่ทุกครั้งตามนิยามใน schema.sql
  {
    const m = require('fs').readFileSync(require('path').join(__dirname, 'schema.sql'), 'utf8').match(/CREATE VIEW IF NOT EXISTS v_sc_booking_summary_by_sku AS[\s\S]*?GROUP BY b\.sku/);
    if (!m) throw new Error('v_sc_booking_summary_by_sku definition not found in schema.sql');
    db.exec('DROP VIEW IF EXISTS v_sc_booking_summary_by_sku');
    db.exec(m[0]);
  }

  // ตัวเลขของ v_sc_data_confidence ยังไม่เคยนับ (ฐานข้อมูลเดิมก่อน 2026-10-20 / ฐานใหม่) → นับครั้งแรกตอนเปิด server
  // ไม่งั้น Dashboard ขึ้นค่าว่างจนจบรอบ sync ถัดไป · หลังจากนี้นับตอนจบทุกรอบ sync (lib/dataCounts.js)
  if (!db.prepare('SELECT 1 FROM sc_data_counts WHERE id = 1').get()) require('../lib/dataCounts').refreshDataCounts(db);

  // รายงาน LINE รายสัปดาห์ (2026-11-13, lib/lineMessaging.js): กลุ่ม/ห้องไลน์ที่บอทถูกเชิญเข้า (บันทึกจาก webhook event join)
  // active = ส่งรายงานเข้ากลุ่มนี้ · line_report_runs = ประวัติการส่ง + token ของรูป (URL สาธารณะที่ LINE ดึงรูป)
  db.exec(`
    CREATE TABLE IF NOT EXISTS line_targets (
      target_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'group',
      name TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      left_at TEXT,
      updated_by TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS line_report_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      period_from TEXT NOT NULL,
      period_to TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      trigger TEXT NOT NULL,
      targets TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      error TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);
  // รายงานรายวัน/สิ้นเดือน (2026-12-16): แต่ละกลุ่มเลือกรับรายงานแยกกัน (active เดิม = รายสัปดาห์) + ตั้งวัน/เวลาส่งจากหน้าเว็บ
  // last_run_date = วันที่ทำรอบล่าสุด กันส่งซ้ำเมื่อ restart · แถวตั้งต้นสร้างตอนเปิด server (lib/lineReportScheduler.js ensureSchedules)
  addColumnIfMissing(db, 'line_targets', 'daily_active', 'daily_active INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'line_targets', 'monthly_active', 'monthly_active INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'line_report_runs', 'report', "report TEXT NOT NULL DEFAULT 'weekly'");
  db.exec(`CREATE TABLE IF NOT EXISTS line_report_schedules (
    report TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    days TEXT NOT NULL,
    time TEXT NOT NULL,
    last_run_date TEXT,
    updated_by TEXT,
    updated_at TEXT
  )`);
  // รายงานรายสัปดาห์ 2 ฉบับ (2026-12-18, lib/weeklyGroupReport.js): ร้านค้า / ห้าง ส่งเข้ากลุ่มไลน์คนละกลุ่ม
  addColumnIfMissing(db, 'line_targets', 'weekly_shop_active', 'weekly_shop_active INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'line_targets', 'weekly_mt_active', 'weekly_mt_active INTEGER NOT NULL DEFAULT 0');
  // กลุ่มลูกค้ารายงานผู้บริหารที่แก้จากหน้าเว็บ (2026-12-18, routes/execGroups.js) — ทับค่าในมาสเตอร์ไฟล์
  // (db/data/weekly-report-master-groups.json) ต่อรหัส · ลบแถว = กลับไปใช้ค่ามาสเตอร์ · อ่านใน lib/masterGroupSales.js classifier()
  db.exec(`CREATE TABLE IF NOT EXISTS exec_customer_groups (
    cust_code TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    grp TEXT NOT NULL,
    note TEXT,
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  // Excel สิ้นเดือน (2026-12-16): บรรทัดใบลดหนี้/รับคืนจาก STCRD (jobs/importFromExpress.js syncSalesLinesMonthly) ·
  // line_report_files = ไฟล์ที่โหลดได้จากลิงก์ในไลน์จนถึง expires_at · line_report_shop_months = ยอด Shop หน้าร้านรายเดือนจาก Choco (ดึงช้า เก็บไว้)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sales_return_lines (
      company   TEXT NOT NULL,
      doc_num   TEXT NOT NULL,
      seq_num   TEXT NOT NULL,
      d         TEXT NOT NULL,
      cust_code TEXT NOT NULL,
      sku       TEXT NOT NULL,
      name      TEXT,
      unit_code TEXT NOT NULL DEFAULT '',
      qty       REAL NOT NULL DEFAULT 0,
      qty_base  REAL NOT NULL DEFAULT 0,
      amount    REAL NOT NULL DEFAULT 0,
      ref_doc   TEXT,
      PRIMARY KEY (company, doc_num, seq_num)
    );
    CREATE INDEX IF NOT EXISTS idx_sales_return_lines_d ON sales_return_lines(d);
    CREATE TABLE IF NOT EXISTS line_report_files (
      token TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS line_report_shop_months (
      ym TEXT PRIMARY KEY,
      amount REAL NOT NULL,
      fetched_at TEXT NOT NULL
    );
  `);

  // Tops เบเกอรี่ (KK = 30-TA/TB/TF) + Saladbar (AA = 30-TD) ไม่แทนด้วยยอดสาขา (2026-10-20, ผู้ใช้แจ้ง "คุณปูยังขาดข้อมูลการขายของ TOP")
  // — ตั้งครั้งเดียวเมื่อยังไม่เคยตั้ง keep_skus · หลังจากนี้แก้ได้ในหน้า Master (lib/chainSales.js)
  const chainRow = db.prepare("SELECT levels_json FROM approval_workflow_templates WHERE entity_type = 'chain_sales_map'").get();
  if (chainRow) {
    let v = null;
    try { v = JSON.parse(chainRow.levels_json); } catch { v = null; }
    if (v?.chains?.TOPS && !Array.isArray(v.chains.TOPS.keep_skus)) {
      v.chains.TOPS.keep_skus = ['KK', 'AA'];
      db.prepare("UPDATE approval_workflow_templates SET levels_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE entity_type = 'chain_sales_map'")
        .run(JSON.stringify(v));
    }
  }

  // ใบเคาะราคา การตลาด (ออนไลน์) — 2026-11-23 (routes/mktPromoDocs.js) · เนื้อหาเอกสารเก็บ body_json ก้อนเดียว
  db.exec(`
    CREATE TABLE IF NOT EXISTS mkt_promo_docs (
      id TEXT PRIMARY KEY, doc_no TEXT UNIQUE, promo_no TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'draft',
      doc_date TEXT NOT NULL, customer_code TEXT NOT NULL, customer_name TEXT, gp REAL NOT NULL DEFAULT 0,
      title TEXT NOT NULL, purpose TEXT, route_id TEXT, body_json TEXT NOT NULL DEFAULT '{}',
      cc_json TEXT NOT NULL DEFAULT '[]', cc_owner INTEGER NOT NULL DEFAULT 1, cc_sent_at TEXT, cc_sent_note TEXT,
      levels_json TEXT NOT NULL DEFAULT '[]', cur_level INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL, created_by_name TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      submitted_at TEXT, approved_at TEXT, reject_reason TEXT, cancelled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS mkt_promo_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, action TEXT NOT NULL, detail TEXT,
      by_uid TEXT, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS mkt_promo_attachments (
      id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, label TEXT, filename TEXT NOT NULL, mime_type TEXT NOT NULL,
      content BLOB NOT NULL, uploaded_by TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS mkt_promo_routes (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, levels_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]',
      sort INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mkt_promo_docs_by ON mkt_promo_docs(created_by, created_at);
    CREATE INDEX IF NOT EXISTS idx_mkt_promo_logs_d ON mkt_promo_logs(doc_id, at);
    CREATE INDEX IF NOT EXISTS idx_mkt_promo_att_d ON mkt_promo_attachments(doc_id);
  `);
  // เส้นทางอนุมัติตั้งต้น (ยังไม่มีชื่อผู้อนุมัติ — แอดมินกำหนดในแท็บ ตั้งค่าเส้นทาง) · ใส่ครั้งเดียว ไม่ทับที่แก้แล้ว
  const insMktRoute = db.prepare('INSERT OR IGNORE INTO mkt_promo_routes (id, name, levels_json, sort) VALUES (?, ?, ?, ?)');
  for (const r of require('../routes/mktPromoDocs').DEFAULT_ROUTES) insMktRoute.run(r.id, r.name, JSON.stringify(r.levels.map(label => ({ label, uids: [] }))), r.sort);
  // อนุมัติจากเอกสารกระดาษ (2026-11-23, ผู้ใช้สั่ง) — ช่วงที่ใบโปรออนไลน์ยังไม่ได้อนุมัติในระบบ ถ่ายรูปเอกสารที่เซ็นแล้วแนบ
  // แล้วผู้บันทึกที่กำหนดกดบันทึกเป็นอนุมัติได้ · ตั้งต้น = คุณอาทิตย์ (uid 3384, arthit@tgm.co.th) · แอดมินแก้รายชื่อได้ในหน้าเมนู
  addColumnIfMissing(db, 'mkt_promo_docs', 'approval_mode', 'approval_mode TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS mkt_promo_settings (key TEXT PRIMARY KEY, value TEXT, updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
  db.prepare("INSERT OR IGNORE INTO mkt_promo_settings (key, value) VALUES ('paper_approvers', ?)").run(JSON.stringify(['3384']));
  // sync ยอดขายแบบเขียนเฉพาะใบที่เปลี่ยน (2026-11-24, jobs/importFromExpress.js syncSales) — hash ของแต่ละใบ +
  // index ไว้ลบ sales_transactions ทีละใบ (company, so_ref) · สร้างครั้งเดียวตอนเริ่ม server (ไม่ใช่ใน worker ระหว่าง sync)
  db.exec(`CREATE TABLE IF NOT EXISTS sales_order_sync (order_id TEXT PRIMARY KEY, company TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_sales_order_sync_co ON sales_order_sync(company);
    CREATE INDEX IF NOT EXISTS idx_sales_tx_company_soref ON sales_transactions(company, so_ref);`);
  // ใบเคาะการตลาด: เอาขั้น/ช่องลงนาม "ธุรการ" ออก (2026-11-24, ผู้ใช้สั่ง) — ทำครั้งเดียว (app_migrations)
  // เส้นทางอนุมัติทุกเส้น + ใบที่ยังไม่อนุมัติ (ร่าง/ถูกตีกลับ/รออนุมัติ offline) · ใบที่อนุมัติแล้ว/ยกเลิกไม่แตะ (เก็บตามที่เกิดจริง)
  db.exec('CREATE TABLE IF NOT EXISTS app_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
  const MKT_NO_CLERK = '20261124_mkt_remove_clerk_level';
  if (!db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(MKT_NO_CLERK)) {
    const strip = (json) => { try { const a = JSON.parse(json || '[]'); const b = a.filter((l) => l && l.label !== 'ธุรการ'); return b.length === a.length ? null : JSON.stringify(b); } catch { return null; } };
    const updRoute = db.prepare('UPDATE mkt_promo_routes SET levels_json = ? WHERE id = ?');
    for (const r of db.prepare('SELECT id, levels_json FROM mkt_promo_routes').all()) { const v = strip(r.levels_json); if (v) updRoute.run(v, r.id); }
    const updDoc = db.prepare('UPDATE mkt_promo_docs SET levels_json = ?, cur_level = 0 WHERE id = ?');
    for (const d of db.prepare("SELECT id, levels_json FROM mkt_promo_docs WHERE status IN ('draft', 'rejected', 'offline')").all()) { const v = strip(d.levels_json); if (v) updDoc.run(v, d.id); }
    db.prepare('INSERT INTO app_migrations (id) VALUES (?)').run(MKT_NO_CLERK);
    console.log('[migrations] ใบเคาะการตลาด: เอาขั้นธุรการออกจากเส้นทาง/ใบที่ยังไม่อนุมัติแล้ว');
  }
  // พัฒนาสินค้าใหม่ (NPD) — 2026-11-25 แยกจากเมนูของตัวอย่าง (routes/npdProjects.js) · flow 13 ขั้นที่ผู้ใช้ยืนยัน
  // สถานะคุมฝั่ง server ทั้งหมด · ข้อมูลทุน (cost_json) ตัดออกจาก response ของผู้ที่ไม่มีสิทธิ์ดูทุน
  db.exec(`
    CREATE TABLE IF NOT EXISTS npd_projects (
      id TEXT PRIMARY KEY, doc_no TEXT UNIQUE, legacy_no TEXT, status TEXT NOT NULL DEFAULT 'draft',
      round INTEGER NOT NULL DEFAULT 1, root_id TEXT, prev_id TEXT,
      cust_code TEXT, cust_name TEXT, header_json TEXT NOT NULL DEFAULT '{}', items_json TEXT NOT NULL DEFAULT '[]',
      head_uid TEXT, flags_json TEXT NOT NULL DEFAULT '{}',
      test_json TEXT, first_lot_json TEXT, cost_json TEXT, price_json TEXT,
      sku_code TEXT, sku_name TEXT,
      return_reason TEXT, returned_from TEXT, cancel_reason TEXT,
      created_by TEXT NOT NULL, created_by_name TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      status_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      submitted_at TEXT, launched_at TEXT, cancelled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS npd_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, action TEXT NOT NULL, from_status TEXT, to_status TEXT,
      detail TEXT, by_uid TEXT, by_name TEXT, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS npd_attachments (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'other', label TEXT, filename TEXT NOT NULL,
      mime_type TEXT NOT NULL, content BLOB NOT NULL, uploaded_by TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS npd_settings (key TEXT PRIMARY KEY, value TEXT, updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE INDEX IF NOT EXISTS idx_npd_projects_by ON npd_projects(created_by, created_at);
    CREATE INDEX IF NOT EXISTS idx_npd_projects_status ON npd_projects(status);
    CREATE INDEX IF NOT EXISTS idx_npd_projects_root ON npd_projects(root_id);
    CREATE INDEX IF NOT EXISTS idx_npd_logs_p ON npd_logs(project_id, id);
    CREATE INDEX IF NOT EXISTS idx_npd_att_p ON npd_attachments(project_id);
  `);
  // ผู้รับผิดชอบรายขั้น — ตั้งต้นว่าง แอดมินกำหนดในแท็บตั้งค่า (ยังไม่ทราบ uid ของพี่หลิน/คุณโอ/RD/บัญชี ณ 2026-11-25)
  const insNpd = db.prepare("INSERT OR IGNORE INTO npd_settings (key, value) VALUES (?, '[]')");
  for (const k of ['lin', 'o', 'rd', 'cost_acct', 'factory_acct']) insNpd.run(k);
  // รหัสลูกค้าที่เคยมียอดขาย: VIEW → ตาราง (2026-12-12) หน้าจัดกลุ่มรอ VIEW นี้ 4.5 วิ ทุกครั้งที่เปิด
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'v_sc_sales_customer_codes' AND type = 'view'").get()) {
    db.exec(`DROP VIEW v_sc_sales_customer_codes;
      CREATE TABLE v_sc_sales_customer_codes (cust_code TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO v_sc_sales_customer_codes (cust_code)
        SELECT DISTINCT cust_code FROM sales_transactions WHERE cust_code IS NOT NULL AND cust_code != '';`);
  }
  runForecastMigrations(db);
}

// Sales Forecast ใหม่ (2026-12-10, แผนที่ผู้ใช้อนุมัติ) — แทนตาราง forecasts เดิม (production มี 0 แถว)
//   หน่วยวางแผน (plan_key): 'C:<ชื่อเครือ>' = corporate แล้วกระจายลงสาขา · 'K:<รหัสลูกค้า>' = รายลูกค้า · 'T:' = ยอดรวม (planner)
//   role_src: 'sales' | 'planner' · สินค้าร่วม (fc_sku_class.class='shared' หรือยังไม่จัด) ใช้ยอด planner เป็นยอดสุดท้าย
//   ยอดที่ sales กรอกให้สินค้าร่วมเก็บไว้ให้ planner ดูรายละเอียดเท่านั้น · แถวโปร (kind='promo') นับเพิ่มเสมอ
//   qty = หน่วยของสินค้า (products.unit = หน่วยสต็อก = qty_base ในประวัติขาย)
function runForecastMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fc_periods (
      ym TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'open', submit_deadline TEXT,
      locked_by TEXT, locked_at TEXT, updated_by TEXT, updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS fc_sku_class (
      sku TEXT PRIMARY KEY, class TEXT NOT NULL CHECK (class IN ('mt_specific','cust_specific','shared')),
      plan_key TEXT, top_share REAL, source TEXT NOT NULL DEFAULT 'auto', set_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS fc_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ym TEXT NOT NULL, plan_key TEXT NOT NULL, level TEXT NOT NULL CHECK (level IN ('corporate','customer','total')),
      corporate TEXT, cust_code TEXT, sku TEXT NOT NULL, unit TEXT,
      qty REAL NOT NULL CHECK (qty >= 0), kind TEXT NOT NULL DEFAULT 'base' CHECK (kind IN ('base','promo')),
      promo_ref TEXT NOT NULL DEFAULT '', promo_from TEXT, promo_to TEXT,
      role_src TEXT NOT NULL CHECK (role_src IN ('sales','planner')), slm_code TEXT,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved')),
      reason TEXT, note TEXT, changed_after_lock INTEGER NOT NULL DEFAULT 0,
      base_avg3 REAL, base_suggest REAL,
      created_by TEXT, updated_by TEXT, approved_by TEXT, approved_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (ym, plan_key, sku, kind, promo_ref, role_src)
    );
    CREATE INDEX IF NOT EXISTS idx_fc_lines_ym_sku ON fc_lines(ym, sku);
    CREATE INDEX IF NOT EXISTS idx_fc_lines_ym_key ON fc_lines(ym, plan_key);
    CREATE TABLE IF NOT EXISTS fc_alloc (
      line_id INTEGER NOT NULL REFERENCES fc_lines(id) ON DELETE CASCADE,
      bucket TEXT NOT NULL, date_from TEXT NOT NULL, date_to TEXT NOT NULL,
      qty REAL NOT NULL DEFAULT 0, is_manual INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (line_id, bucket)
    );
    CREATE TABLE IF NOT EXISTS fc_branch_split (
      line_id INTEGER NOT NULL REFERENCES fc_lines(id) ON DELETE CASCADE,
      cust_code TEXT NOT NULL, share REAL NOT NULL, is_manual INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (line_id, cust_code)
    );
    CREATE TABLE IF NOT EXISTS fc_line_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, line_id INTEGER NOT NULL, ym TEXT, plan_key TEXT, sku TEXT,
      action TEXT NOT NULL, from_qty REAL, to_qty REAL, detail TEXT, by_uid TEXT,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_fc_hist_line ON fc_line_history(line_id, id);
    CREATE TABLE IF NOT EXISTS fc_holidays (d TEXT PRIMARY KEY, label TEXT, updated_by TEXT);
    CREATE TABLE IF NOT EXISTS fc_settings (key TEXT PRIMARY KEY, value TEXT, updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    -- จับคู่รหัสสินค้าในไฟล์ forecast ที่ลูกค้า/ห้างส่งมา → SKU ของเรา (ต่อเครือหรือต่อลูกค้า) · factor = คูณจำนวนในไฟล์ให้เป็นหน่วยของเรา
    CREATE TABLE IF NOT EXISTS fc_item_map (map_key TEXT NOT NULL, ext_code TEXT NOT NULL, sku TEXT NOT NULL, factor REAL NOT NULL DEFAULT 1 CHECK (factor > 0),
      ext_name TEXT, set_by TEXT, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY (map_key, ext_code));
    DROP VIEW IF EXISTS v_fc_final;
    CREATE VIEW v_fc_final AS
      SELECT l.id AS line_id, l.ym, a.bucket, a.date_from, a.date_to, l.sku, l.plan_key, l.corporate,
             COALESCE(b.cust_code, l.cust_code) AS cust_code, l.kind, l.role_src, l.status,
             a.qty * COALESCE(b.share, 1) AS qty
      FROM fc_lines l
      JOIN fc_alloc a ON a.line_id = l.id
      LEFT JOIN fc_branch_split b ON b.line_id = l.id
      LEFT JOIN fc_sku_class c ON c.sku = l.sku
      WHERE l.kind = 'promo'
         OR (l.role_src = 'planner' AND COALESCE(c.class, 'shared') = 'shared')
         OR (l.role_src = 'sales' AND COALESCE(c.class, 'shared') <> 'shared');
  `);
  // ใบเคาะ → Forecast อัตโนมัติ (2026-12-11, ผู้ใช้อนุมัติแผน) ดู lib/fcPromoSync.js
  //   fc_link = ติ๊ก "นำยอดเข้า Forecast" ในใบเคาะ · แถว source='promo_doc' = ระบบสร้างจากใบเคาะ
  //   src_total/src_normal/src_qty = ยอดรวมช่วงโปร / ยอดปกติช่วงวันโปร / ส่วนเพิ่ม (= qty เมื่อไม่ได้แก้เอง)
  //   manual_override = เซลส์แก้ยอดเองแล้ว (sync ไม่ทับ แต่แจ้งยอดใบเคาะล่าสุด) · src_note = คำเตือน
  addColumnIfMissing(db, 'promo_draft_headers', 'fc_link', 'fc_link INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'fc_lines', 'source', "source TEXT NOT NULL DEFAULT 'manual'");
  addColumnIfMissing(db, 'fc_lines', 'src_qty', 'src_qty REAL');
  addColumnIfMissing(db, 'fc_lines', 'src_total', 'src_total REAL');
  addColumnIfMissing(db, 'fc_lines', 'src_normal', 'src_normal REAL');
  addColumnIfMissing(db, 'fc_lines', 'manual_override', 'manual_override INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'fc_lines', 'src_note', 'src_note TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS fc_promo_sync (draft_no TEXT PRIMARY KEY, fp TEXT, synced_at TEXT NOT NULL, summary_json TEXT NOT NULL DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS idx_fc_lines_promo_ref ON fc_lines(promo_ref) WHERE promo_ref <> '';`);
  // Role ของตำแหน่ง (2026-12-25, หน้า "ผู้ใช้และสิทธิ์") ดู lib/positions.js — NULL = ยังไม่ได้ตั้ง ใช้ role ที่คนในตำแหน่งมีอยู่
  addColumnIfMissing(db, 'nav_perms_deptpos', 'role', 'role TEXT');
}

module.exports = { runMigrations, columnExists, addColumnIfMissing };
