'use strict';

// ตำแหน่งและสิทธิ์ (2026-12-25, ผู้ใช้เลือก "ตำแหน่งเดียวกันใช้ Role เดียวกัน") — ตั้งสิทธิ์ที่ตำแหน่งที่เดียว ผู้ใช้แค่เลือกตำแหน่ง
//   ตำแหน่ง = แผนก|ตำแหน่ง (คีย์เดียวกับ nav_perms_deptpos) · เก็บ Role ที่ nav_perms_deptpos.role, หน้าที่เข้าได้ที่ pages_json,
//   ขอบเขตยอดขายที่ config sales_teams.pos_defaults (lib/salesTeams.js)
//   pages_json '[]' = ยังไม่ได้ตั้ง → เมนูใช้ค่าตาม Role (buildSB ในหน้าเว็บ) จึงไม่ให้บันทึกแบบไม่เลือกหน้าเลย
//   บันทึก Role = ปรับ sc_users.role ของทุกคนในตำแหน่ง ยกเว้น superadmin / service_readonly
const st = require('./salesTeams');
const access = require('./salesAccess');
const { clearScopeCache } = require('./customerScope');

const FIXED = new Set(['superadmin', 'service_readonly']); // role ที่ไม่เปลี่ยนตามตำแหน่ง
const BUILTIN = new Set(['admin', 'sales_manager', 'sales_secretary', 'sales_officer', 'sales_worker', 'marketing_manager', 'marketing', 'report_admin',
  'planning_manager', 'planning_officer', 'planning_worker', 'planning', 'warehouse', 'sales', 'manager', 'officer', 'worker']);
const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
const T = v => String(v ?? '').trim();
const parse = v => { try { const x = JSON.parse(v); return Array.isArray(x) ? x : []; } catch { return []; } };
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

function overview(db) {
  const cfg = st.loadConfig(db), edit = access.editable(cfg), users = st.usersOf(db);
  const map = new Map();
  const at = (key, department, position) => map.get(key) || map.set(key, { key, department, position, stored: null, pages: null, people: [] }).get(key);
  for (const u of users) {
    if (u.role === 'service_readonly') continue;
    at(st.posKeyOf(u), u.department || '', u.position || '').people.push({ uid: u.uid, name: u.name, role: u.role, active: u.is_active !== 0, own_scope: !!edit.scopes[u.uid] });
  }
  for (const r of db.prepare('SELECT group_key, pages_json, role FROM nav_perms_deptpos').all()) {
    if (!map.has(r.group_key) && !r.role) continue; // ค่าเก่าของตำแหน่งที่ไม่มีคนแล้ว
    const i = r.group_key.indexOf('|'), p = at(r.group_key, r.group_key.slice(0, i), r.group_key.slice(i + 1));
    const pages = parse(r.pages_json);
    p.stored = r.role || null; p.pages = pages.length ? pages : null;
  }
  // ค่าที่ได้เมื่อไม่ตั้งที่ตำแหน่ง — ใช้แสดงในตัวเลือก "ตามเดิม"
  const bare = { ...cfg, ...edit, follow_members: true, pos_defaults: {} };
  const byUid = new Map(users.map(u => [u.uid, u]));
  return {
    active: cfg.follow_members, teams: cfg.teams,
    positions: [...map.values()].map(({ stored, ...p }) => {
      const roles = [...new Set(p.people.filter(x => !FIXED.has(x.role)).map(x => x.role))];
      const role = stored || (roles.length === 1 ? roles[0] : null);
      return { ...p, role, mixed: roles.some(r => r !== role), scope: edit.pos_defaults[p.key]?.scope || null,
        fallback: [...new Set(p.people.map(x => st.inheritedSet(byUid.get(x.uid), bare).set.scope))] };
    }).sort((a, b) => (a.department + '|' + a.position).localeCompare(b.department + '|' + b.position, 'th')),
  };
}

// items: [{department, position, role?, pages?, scope? (null = ล้าง), create?, seen?}] — บันทึกทั้งชุดหรือไม่บันทึกเลย
//   seen = uid ที่หน้าจอบอกว่า Role จะเปลี่ยน · ไม่ตรงกับของจริง (มีคนแก้ระหว่างนั้น) = ให้โหลดใหม่
function save(db, items, user) {
  if (!Array.isArray(items) || !items.length || items.length > 200) fail('ไม่มีรายการให้บันทึก');
  const known = new Set([...BUILTIN, ...db.prepare('SELECT role_id FROM nav_roles').all().map(r => r.role_id)]);
  const clean = items.map(x => {
    const department = T(x?.department), position = T(x?.position), name = `${position || 'ไม่ระบุตำแหน่ง'} ${department}`.trim();
    if (department.includes('|') || position.includes('|') || department.length > 100 || position.length > 100) fail('ชื่อแผนกหรือตำแหน่งไม่ถูกต้อง');
    if (x.create && (!department || !position)) fail('กรุณาใส่ชื่อแผนกและตำแหน่ง');
    if (x.create && !x.role) fail(`กรุณาเลือก Role ของ ${name}`);
    if (x.role !== undefined && (FIXED.has(x.role) || !known.has(x.role))) fail(`Role ของ ${name} ไม่ถูกต้อง`);
    let pages;
    if (x.pages !== undefined) {
      if (!Array.isArray(x.pages) || x.pages.some(p => !/^[a-z_]{1,40}$/i.test(String(p)))) fail(`รายการหน้าของ ${name} ไม่ถูกต้อง`);
      pages = [...new Set(x.pages.map(String))];
      if (!pages.length) fail(`เลือกหน้าให้ ${name} อย่างน้อย 1 หน้า`);
    }
    const scope = x.scope === undefined ? undefined : access.cleanScope(db, x.scope ? { scope: x.scope } : null, { dept: true });
    return { key: st.posKeyOf({ department, position }), name, role: x.role, pages, scope, create: !!x.create, seen: Array.isArray(x.seen) ? x.seen.map(String) : null };
  });
  if (new Set(clean.map(x => x.key)).size !== clean.length) fail('มีตำแหน่งซ้ำในรายการ');
  db.exec('BEGIN IMMEDIATE');
  try {
    const users = st.usersOf(db);
    const get = db.prepare('SELECT pages_json, role FROM nav_perms_deptpos WHERE group_key = ?');
    const put = db.prepare(`INSERT INTO nav_perms_deptpos (group_key, pages_json, role, updated_by, updated_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(group_key) DO UPDATE SET pages_json = excluded.pages_json, role = excluded.role, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
    const setRole = db.prepare("UPDATE sc_users SET role = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE uid = ?");
    const log = db.prepare('INSERT INTO audit_log (uid, role, action, target, detail) VALUES (?, ?, ?, ?, ?)');
    const cfg = st.loadConfig(db), edit = access.editable(cfg), pos = { ...edit.pos_defaults };
    let changed = 0, scopeTouched = false;
    for (const x of clean) {
      const cur = get.get(x.key), people = users.filter(u => st.posKeyOf(u) === x.key);
      if (x.create && (cur?.role || people.length)) fail(`มีตำแหน่ง ${x.name} อยู่แล้ว`, 409);
      if (!x.create && !cur && !people.length) fail(`ไม่พบตำแหน่ง ${x.name} โหลดหน้าใหม่แล้วลองอีกครั้ง`, 409);
      const move = x.role === undefined ? [] : people.filter(u => !FIXED.has(u.role) && u.role !== x.role);
      if (x.role !== undefined && !same(move.map(u => u.uid), x.seen || [])) fail(`ข้อมูลผู้ใช้ใน ${x.name} เปลี่ยนไปหลังจากเปิดหน้านี้ โหลดหน้าใหม่แล้วลองอีกครั้ง`, 409);
      if (x.role !== undefined || x.pages) put.run(x.key, x.pages ? JSON.stringify(x.pages) : cur?.pages_json || '[]', x.role ?? cur?.role ?? null, user.uid);
      for (const u of move) setRole.run(x.role, u.uid);
      changed += move.length;
      const before = { role: cur?.role || null, pages: parse(cur?.pages_json), scope: pos[x.key]?.scope || null };
      if (x.scope !== undefined) { scopeTouched = true; if (x.scope) pos[x.key] = x.scope; else delete pos[x.key]; }
      log.run(user.uid, user.role, 'SAVE_POSITION', x.key, JSON.stringify({ before, after: { role: x.role, pages: x.pages, scope: x.scope }, users: move.map(u => ({ uid: u.uid, from: u.role, to: x.role })) }));
    }
    if (scopeTouched) st.saveConfig(db, cfg.follow_members ? { ...cfg, pos_defaults: pos } : { ...cfg, next: { ...edit, pos_defaults: pos } }, user.uid);
    db.exec('COMMIT');
    return { ok: true, active: cfg.follow_members, users_changed: changed };
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; } finally { clearScopeCache(); }
}

// ลบได้เฉพาะตำแหน่งที่ไม่มีคน
function remove(db, key, user) {
  if (st.usersOf(db).some(u => st.posKeyOf(u) === key)) fail('ยังมีคนอยู่ในตำแหน่งนี้ ย้ายคนออกก่อนจึงลบได้', 409);
  const cur = db.prepare('SELECT pages_json, role FROM nav_perms_deptpos WHERE group_key = ?').get(key);
  if (!cur) fail('ไม่พบตำแหน่งนี้', 404);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM nav_perms_deptpos WHERE group_key = ?').run(key);
    const cfg = st.loadConfig(db), drop = o => { const n = { ...o }; delete n[key]; return n; };
    st.saveConfig(db, { ...cfg, pos_defaults: drop(cfg.pos_defaults), next: cfg.next ? { ...cfg.next, pos_defaults: drop(cfg.next.pos_defaults || {}) } : cfg.next }, user.uid);
    db.prepare('INSERT INTO audit_log (uid, role, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(user.uid, user.role, 'DELETE_POSITION', key, JSON.stringify(cur));
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; } finally { clearScopeCache(); }
}

module.exports = { overview, save, remove };
