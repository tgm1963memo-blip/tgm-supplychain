// ทีมขาย + สิทธิ์ดูยอดขาย (2026-10-03, ผู้ใช้กำหนด)
//   · ทีมห้าง = แผนกขายธุรกิจค้าปลีก: Sales Director ดูทั้งแผนก, Senior Sales Manager ดูเฉพาะน้องที่เลือก
//   · ทีมร้านค้า = ฝ่ายขายร้านค้า + ธุรกิจค้าส่ง: ผู้จัดการ (Sales Manager) ดูทั้งแผนก
//   · Sales ดูเฉพาะของตัวเอง · ผู้บริหาร/admin/แผนกอื่นที่เป็นผู้จัดการ ดูทั้งหมด
// ตั้งค่าได้ในหน้า จัดการกลุ่ม → 👥 ทีมขาย (entity 'sales_teams' ใน approval_workflow_templates):
//   { teams: [{id, name, depts:[...]}], scopes: { uid: {scope, members:[uid]} } }
//   scope: 'self' | 'dept' | 'team' | 'teams' | 'members' | 'all' — ไม่ได้ตั้ง = ค่าเริ่มต้นตามตำแหน่ง (defaultScope)
//   'teams' (2026-10-03 รองรับการตั้งค่าผู้บริหาร): ดูเฉพาะทีมที่เลือก {teams:[id]} · 'members' ของผู้ที่ไม่อยู่ในทีมขาย
//   (เช่น ผู้บริหาร) เลือกได้จากทุกทีม
// ใครเห็นยอดของใคร (2026-12-25): ลำดับ = ตั้งรายคน (scopes) → ตำแหน่ง (pos_defaults) → ค่าตั้งต้นของแผนก (dept_defaults) → ตามตำแหน่ง (defaultScope)
//   follow_members: true = ยอดของคนที่เลือกตามมาเอง (รหัสที่คนนั้นเป็นเจ้าของ) · ยังไม่เปิด = กติกา 2026-12-07 (รหัสที่ติ๊กเองเท่านั้น)
//   next: {scopes, dept_defaults} = ค่าที่ตั้งเตรียมไว้ก่อนเปิดใช้ (ยังไม่มีผล) · rollback = ค่าเดิมสำหรับย้อนกลับ · ดู lib/salesAccess.js
//   'members' เลือกปนกันได้ {members:[uid], depts:[แผนก], teams:[id]}
// ยอดขายผูกกับผู้ใช้ผ่านรหัส Sales ใน Express (sc_users.slm_codes คั่น ,)
const ENTITY = 'sales_teams';
const SCOPES = ['self', 'dept', 'team', 'teams', 'members', 'all'];
const DEFAULT_TEAMS = [
  { id: 'mt', name: 'ทีมห้าง', depts: ['แผนกขายธุรกิจค้าปลีก'] },
  { id: 'store', name: 'ทีมร้านค้า', depts: ['ฝ่ายขายร้านค้า', 'ธุรกิจค้าส่ง'] },
];
// sales_secretary = เลขาฝ่ายขาย (2026-12-14): เห็นเหมือนผู้จัดการ (ทั้งทีมร้านค้า+ค้าส่ง) แต่ไม่อยู่ในรายการ role ที่อนุมัติได้
const SALES_ROLES = new Set(['sales', 'sales_manager', 'sales_officer', 'sales_worker', 'sales_secretary']);
const ALL_ROLES = new Set(['superadmin', 'admin', 'manager', 'planning_manager']);
const parse = v => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; } };
// + รหัสพนักงาน Bplus โรงงาน (2026-10-07, sc_users.bplus_codes "05") → "BP-05" = รหัส Sales ของยอดโรงงานที่ยังไม่จับคู่รหัส Express
const codesOf = u => {
  const raw = String(u?.slm_codes || '').trim();
  const list = raw ? raw.split(',') : (u?.slm_id ? [u.slm_id] : []);
  const bp = String(u?.bplus_codes || '').split(',').map(x => x.trim()).filter(Boolean).map(x => `BP-${x}`);
  return [...new Set([...list, ...bp].map(x => String(x).trim()).filter(Boolean))];
};

function loadConfig(db) {
  const row = db.prepare('SELECT levels_json FROM approval_workflow_templates WHERE entity_type = ?').get(ENTITY);
  const v = parse(row?.levels_json);
  const teams = Array.isArray(v?.teams) && v.teams.length ? v.teams : DEFAULT_TEAMS;
  const scopes = v?.scopes && typeof v.scopes === 'object' ? v.scopes : {};
  const obj = x => (x && typeof x === 'object' && !Array.isArray(x) ? x : null);
  return { teams, scopes, saved: !!row, dept_defaults: obj(v?.dept_defaults) || {}, pos_defaults: obj(v?.pos_defaults) || {}, follow_members: v?.follow_members === true, next: obj(v?.next), rollback: obj(v?.rollback) };
}
// บันทึก config ทั้งก้อน — ฟิลด์ที่ยังไม่ใช้ไม่เก็บ
function saveConfig(db, cfg, byUid) {
  const value = { teams: cfg.teams, scopes: cfg.scopes || {} };
  if (Object.keys(cfg.dept_defaults || {}).length) value.dept_defaults = cfg.dept_defaults;
  if (Object.keys(cfg.pos_defaults || {}).length) value.pos_defaults = cfg.pos_defaults;
  if (cfg.follow_members) value.follow_members = true;
  if (cfg.next) value.next = cfg.next;
  if (cfg.rollback) value.rollback = cfg.rollback;
  db.prepare(`INSERT INTO approval_workflow_templates (entity_type, levels_json, updated_by, updated_at) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(entity_type) DO UPDATE SET levels_json = excluded.levels_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(ENTITY, JSON.stringify(value), byUid || null);
}
function validateConfig(cfg) {
  if (!cfg || !Array.isArray(cfg.teams)) return 'รูปแบบการตั้งค่าทีมไม่ถูกต้อง';
  const ids = new Set(), depts = new Set();
  for (const t of cfg.teams) {
    if (!t || !String(t.id || '').trim() || !String(t.name || '').trim()) return 'กรุณาตั้งชื่อทีมให้ครบ';
    if (ids.has(t.id)) return `รหัสทีม "${t.id}" ซ้ำ`;
    ids.add(t.id);
    for (const d of t.depts || []) { if (depts.has(d)) return `แผนก "${d}" อยู่หลายทีม`; depts.add(d); }
  }
  for (const [uid, s] of Object.entries(cfg.scopes || {})) {
    if (!SCOPES.includes(s?.scope)) return `สิทธิ์ดูยอดของ ${uid} ไม่ถูกต้อง`;
    if (s.members && !Array.isArray(s.members)) return `รายชื่อลูกทีมของ ${uid} ไม่ถูกต้อง`;
    if (s.scope === 'teams' && (!Array.isArray(s.teams) || !s.teams.length)) return `กรุณาเลือกทีมที่ ${uid} ดูได้อย่างน้อย 1 ทีม`;
    if (s.scope === 'teams' && s.teams.some(id => !ids.has(id))) return `ทีมที่เลือกให้ ${uid} ไม่มีอยู่`;
  }
  return null;
}

// คีย์ตำแหน่ง "แผนก|ตำแหน่ง" — ตรงกับ nav_perms_deptpos และ _permGroupKey ในหน้าเว็บ
const posKeyOf = u => `${u?.department || 'Unassigned department'}|${u?.position || 'Unassigned position'}`;
const teamOfDept = (teams, dept) => teams.find(t => (t.depts || []).includes(dept)) || null;
// ค่าเริ่มต้นตามตำแหน่ง/role (ใช้เมื่อยังไม่ได้ตั้งรายคน)
function defaultScope(u, teams) {
  const pos = String(u.position || '').toLowerCase();
  if (!teamOfDept(teams, u.department)) {
    // แผนกนอกทีมขาย (ผู้บริหาร, พัฒนาระบบ, Audit …): ผู้จัดการ/admin ดูทั้งหมด, อื่นๆ เฉพาะตัวเอง
    return ALL_ROLES.has(u.role) || ['sales_manager', 'manager'].includes(u.role) ? 'all' : 'self';
  }
  if (ALL_ROLES.has(u.role)) return 'all';
  if (/senior\s*sales\s*manager/.test(pos)) return 'members';
  if (/sales\s*director|sales\s*manager/.test(pos)) return 'dept';
  // role ผู้จัดการฝ่ายขาย แต่ตำแหน่งในระบบไม่ใช่ Manager (เช่น ผจก.ธุรกิจค้าส่ง ตำแหน่ง "Sales") = ทั้งแผนก
  if (u.role === 'sales_manager') return 'dept';
  // เลขาฝ่ายขาย (2026-12-14, ผู้ใช้เลือก "เห็นทั้งสองแผนก") = ทั้งทีม (ร้านค้า + ค้าส่ง)
  if (u.role === 'sales_secretary') return 'team';
  return 'self';
}

// อยู่ฝ่ายขาย (role ขาย หรือแผนกในทีมขาย) — นอกนั้นไม่ถูกจำกัดจนกว่าจะตั้งรายคน/รายแผนก
const isSalesSide = (u, teams) => SALES_ROLES.has(u?.role) || !!teamOfDept(teams, u?.department);

// ค่าที่มีผลกับผู้ใช้ + มาจากไหน: set (รายคน) / pos (ตั้งที่ตำแหน่ง) / dept (แผนก — ตั้งไว้ก่อนมีหน้าตำแหน่ง) / default (ตาม role)
function effectiveSet(me, cfg) {
  const own = cfg.scopes[me.uid];
  if (own?.scope && SCOPES.includes(own.scope)) return { set: own, source: 'set' };
  return inheritedSet(me, cfg);
}
function inheritedSet(me, cfg) {
  const pos = cfg.follow_members ? cfg.pos_defaults?.[posKeyOf(me)] : null;
  if (pos?.scope && SCOPES.includes(pos.scope)) return { set: pos, source: 'pos' };
  const dept = cfg.follow_members ? cfg.dept_defaults?.[me.department || ''] : null;
  if (dept?.scope && SCOPES.includes(dept.scope)) return { set: dept, source: 'dept' };
  return { set: { scope: cfg.follow_members && !isSalesSide(me, cfg.teams) ? 'all' : defaultScope(me, cfg.teams) }, source: 'default' };
}

function usersOf(db) {
  return db.prepare('SELECT uid, name, role, department, position, slm_id, slm_codes, bplus_codes, is_active FROM sc_users').all();
}

// สิทธิ์ดูยอดของผู้ใช้: {scope, source, all, uids, codes, members, team}
function scopeFor(db, uid, cfg = loadConfig(db), users = usersOf(db)) {
  const me = users.find(u => u.uid === uid);
  if (!me) return { scope: 'self', source: 'none', all: false, uids: [], codes: [], members: [] };
  const { set, source } = effectiveSet(me, cfg);
  const scope = set.scope;
  const team = teamOfDept(cfg.teams, me.department);
  const active = users.filter(u => u.is_active !== 0);
  let pool;
  if (scope === 'all') pool = null;
  else if (scope === 'team') pool = team ? active.filter(u => (team.depts || []).includes(u.department)) : [me];
  else if (scope === 'teams') {
    const depts = new Set(cfg.teams.filter(t => (set?.teams || []).includes(t.id)).flatMap(t => t.depts || []));
    pool = active.filter(u => depts.has(u.department));
  }
  else if (scope === 'dept') pool = active.filter(u => u.department && u.department === me.department);
  else if (scope === 'members') {
    const m = new Set([uid, ...(set.members || [])]);
    const depts = new Set([...(set.depts || []), ...cfg.teams.filter(t => (set.teams || []).includes(t.id)).flatMap(t => t.depts || [])]);
    pool = active.filter(u => m.has(u.uid) || (u.department && depts.has(u.department)));
  }
  else pool = [me];
  if (pool && !pool.some(u => u.uid === uid)) pool.push(me);
  // รหัสที่ดูยอดได้ = รหัสที่ติ๊กไว้ในหน้าจัดการผู้ใช้ของคนนั้นเท่านั้น (2026-12-07, ผู้ใช้สั่ง "ปรับสิทธิการมองเห็นยอดขายให้ตรงกับ
  // ที่ตั้งค่า") — เดิมรวมรหัสของทุกคนในทีม/ลูกทีม (pool) ทำให้คุณเป็ดเห็นยอดทั้งฝ่ายร้านค้าทั้งที่ในฟอร์มติ๊กแค่ 500,108
  // ทีม/ลูกทีม (pool → uids) ยังใช้กับรายชื่อในตัวกรอง และลูกค้าเจ้า MT ของลูกทีม (lib/customerScope.js) ตามเดิม
  // เลขาฝ่ายขาย (sales_secretary) ไม่มีรหัสขายของตัวเอง → เห็นรหัสของทุกคนในขอบเขต (ทั้งทีม) · ถ้าติ๊กรหัสเองไว้ ใช้ที่ติ๊ก
  // follow_members (2026-12-25, ผู้ใช้เลือก "ยอดตามมาเอง"): + รหัสที่คนใน pool เป็นเจ้าของ (codeOwners) — ไม่รวมรหัสที่คนนั้นแค่ติ๊กไว้ดู
  // ไม่งั้นสิทธิ์ไหลต่อจากผู้จัดการคนอื่น · แทนกติกา 2026-12-07 เมื่อเปิดใช้แล้วเท่านั้น
  const codes = !pool ? [] : cfg.follow_members ? followCodes(me, pool, active) : me.role === 'sales_secretary' && !codesOf(me).length ? [...new Set(pool.flatMap(codesOf))] : codesOf(me);
  return {
    scope, source, all: !pool, scope_teams: ['teams', 'members'].includes(scope) ? (set.teams || []) : [], scope_depts: scope === 'members' ? (set.depts || []) : [], team: team ? { id: team.id, name: team.name } : null,
    uids: pool ? pool.map(u => u.uid) : [], codes,
    members: pool ? pool.map(u => ({ uid: u.uid, name: u.name, department: u.department || '', position: u.position || '', codes: cfg.follow_members ? codesOf(u).filter(c => codes.includes(c)) : codesOf(u) })) : [],
  };
}

function followCodes(me, pool, active) {
  const uids = new Set(pool.map(u => u.uid)), out = new Set(codesOf(me));
  for (const [c, u] of codeOwners(active)) if (uids.has(u.uid)) out.add(c);
  return [...out];
}

// ตัวเลือกกรองตามทีม/แผนก (สำหรับผู้ที่ดูได้ทั้งหมด หรือทั้งทีม): [{label, codes}]
function teamFilters(cfg, users, sc) {
  const active = users.filter(u => u.is_active !== 0);
  const out = [];
  const teams = sc.all ? cfg.teams : sc.scope === 'team' && sc.team ? cfg.teams.filter(t => t.id === sc.team.id)
    : (sc.scope_teams || []).length ? cfg.teams.filter(t => (sc.scope_teams || []).includes(t.id)) : [];
  for (const t of teams) {
    const tu = active.filter(u => (t.depts || []).includes(u.department));
    out.push({ kind: 'team', label: t.name, codes: [...new Set(tu.flatMap(codesOf))] });
    for (const d of t.depts || []) out.push({ kind: 'dept', label: d, codes: [...new Set(tu.filter(u => u.department === d).flatMap(codesOf))] });
  }
  for (const d of (sc.scope_depts || []).filter(x => !out.some(o => o.kind === 'dept' && o.label === x))) {
    out.push({ kind: 'dept', label: d, codes: [...new Set(active.filter(u => u.department === d).flatMap(codesOf))] });
  }
  // เมื่อยอดตามคนแล้ว ตัวกรองต้องไม่พารหัสที่ผู้ใช้ไม่มีสิทธิ์มาด้วย (เช่น รหัสที่ผู้จัดการคนอื่นติ๊กไว้ดู)
  if (cfg.follow_members && !sc.all) { const ok = new Set(sc.codes); out.forEach(f => { f.codes = f.codes.filter(c => ok.has(c)); }); }
  return out;
}

// เจ้าของรหัส Sales (2026-12-07): slm_codes คือรหัสที่ "ดูยอดได้" — ผู้จัดการ/ผู้ประสานงานจึงติ๊กรหัสของลูกทีมไว้ด้วย
// รหัสหนึ่งจึงมีหลายคนติ๊ก · เจ้าของจริง (ข้อแรกที่ได้คนเดียว): ① slm_id ตรงรหัส ② คนที่ไม่ใช่ sales_manager ที่ติ๊กไว้น้อยรหัส
// ที่สุด ③ sales_manager คนเดียวที่ติ๊ก · ไม่ได้คนเดียวทุกข้อ = ไม่มีเจ้าของ (เช่น 215 ที่คุณแต้วและคุณตุ๊กตาติ๊กทั้งคู่)
// claimsOf = รหัสที่นับ (ค่าเริ่มต้นรวม BP-xx เหมือน codesOf) → Map<code, user> · หน้าเว็บใช้กติกาเดียวกัน (_sdSlmOwners)
function codeOwners(users, claimsOf = codesOf) {
  const claims = new Map();
  for (const u of users) for (const c of claimsOf(u)) (claims.get(c) || claims.set(c, []).get(c)).push(u);
  const out = new Map();
  for (const [c, us] of claims) {
    const bySlm = us.filter(u => String(u.slm_id || '').trim() === c);
    if (bySlm.length === 1) { out.set(c, bySlm[0]); continue; }
    const staff = us.filter(u => u.role !== 'sales_manager').sort((a, b) => claimsOf(a).length - claimsOf(b).length);
    if (staff.length && (staff.length === 1 || claimsOf(staff[0]).length < claimsOf(staff[1]).length)) { out.set(c, staff[0]); continue; }
    const mgrs = us.filter(u => u.role === 'sales_manager');
    if (mgrs.length === 1) out.set(c, mgrs[0]);
  }
  return out;
}
// ผู้ใช้ชุดเดิมแต่ slm_codes เหลือเฉพาะรหัสที่ตัวเองเป็นเจ้าของ (คงลำดับเดิม) — ให้งานที่ต้องการ "รหัสของคนนี้" จริงๆ
// (ชื่อเซลส์ในหน้าของตัวอย่าง, จับชื่อเล่นในหมายเหตุ) ไม่นับรหัสลูกทีมที่ติ๊กไว้เพื่อดูยอด
// keepManagers: sales_manager คงรายการเดิม — งานเดิมจัดการผู้จัดการแยกอยู่แล้ว (ใช้แค่ slm_id หรือรหัสแรก) ให้ผลเหมือนก่อนเปลี่ยน
function withOwnCodes(users, { keepManagers = false } = {}) {
  const T = s => String(s ?? '').trim();
  const claimsOf = u => [...new Set(T(u.slm_codes || u.slm_id).split(',').map(T).filter(Boolean))];
  const owner = codeOwners(users, claimsOf);
  return users.map(u => {
    if (keepManagers && u.role === 'sales_manager') return u;
    const own = claimsOf(u).filter(c => owner.get(c) === u);
    return { ...u, slm_codes: own.length ? own.join(',') : null };
  });
}

module.exports = { ENTITY, SCOPES, SALES_ROLES, DEFAULT_TEAMS, isSalesSide, effectiveSet, inheritedSet, saveConfig, loadConfig, validateConfig, defaultScope, scopeFor, teamFilters, usersOf, codesOf, posKeyOf, teamOfDept, codeOwners, withOwnCodes };
