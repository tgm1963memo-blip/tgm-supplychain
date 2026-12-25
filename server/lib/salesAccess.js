'use strict';

// หน้า "ใครเห็นยอดของใคร" (2026-12-25, ผู้ใช้ขอให้ตั้งสิทธิ์ดูยอดขายง่ายขึ้น) — กติกาอยู่ที่ lib/salesTeams.js scopeFor
// ก่อนเปิดใช้: ทุกการแก้เก็บใน config.next ยังไม่มีผลกับใคร · review() เทียบสิทธิ์เดิม/ใหม่ทุกคน · activate() ย้าย next มาใช้จริง
// และเอารหัสลูกน้องที่หัวหน้าเคยติ๊กซ้ำออก (ไม่งั้นถอดชื่อลูกน้องภายหลังแล้วยังเห็นยอด) · rollback() คืนค่าเดิม
// หลังเปิดใช้: setUser/setDept มีผลทันที
const crypto = require('node:crypto');
const st = require('./salesTeams');
const cs = require('./customerScope');
const { loadCodeMap } = require('./promoNumber');

const DEPT_SCOPES = ['all', 'self', 'dept', 'team'];
const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
const listOf = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
const uniq = a => [...new Set(a)];
const isPerson = u => u.is_active !== 0 && u.role !== 'service_readonly';
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

function audit(db, user, action, target, detail) {
  db.prepare('INSERT INTO audit_log (uid, role, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(user.uid, user.role, action, target, JSON.stringify(detail));
}
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); cs.clearScopeCache(); return r; }
  catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); cs.clearScopeCache(); throw e; }
}

// ค่าที่หน้าตั้งค่าใช้แก้: เปิดใช้แล้ว = ค่าจริง · ยังไม่เปิด = ค่าที่เตรียมไว้ (เริ่มจากค่าจริงปัจจุบัน)
function editable(cfg) {
  if (cfg.follow_members) return { scopes: cfg.scopes, dept_defaults: cfg.dept_defaults, pos_defaults: cfg.pos_defaults };
  return { scopes: cfg.next?.scopes || cfg.scopes, dept_defaults: cfg.next?.dept_defaults || cfg.dept_defaults, pos_defaults: cfg.next?.pos_defaults || cfg.pos_defaults };
}
const planned = cfg => ({ ...cfg, ...editable(cfg), follow_members: true });

// ผู้ใช้หลังเอารหัสที่ติ๊กซ้ำออก: รหัสที่คนอื่นใน pool เป็นเจ้าของ (จะตามมาเองอยู่แล้ว) · คนที่เห็นทุกคนไม่แตะ
function stripTicks(db, cfg, users) {
  const owners = st.codeOwners(users.filter(u => u.is_active !== 0));
  const removed = new Map();
  const out = users.map(u => {
    if (!isPerson(u)) return u;
    const sc = st.scopeFor(db, u.uid, cfg, users);
    if (sc.all) return u;
    const pool = new Set(sc.uids);
    const dup = c => { const o = owners.get(c); return !!o && o.uid !== u.uid && pool.has(o.uid); };
    const slm = listOf(u.slm_codes), bp = listOf(u.bplus_codes);
    const slmKeep = slm.filter(c => !dup(c)), bpKeep = bp.filter(c => !dup(`BP-${c}`));
    if (slmKeep.length === slm.length && bpKeep.length === bp.length) return u;
    const next = { ...u, slm_codes: slmKeep.join(',') || null, bplus_codes: bpKeep.join(',') || null };
    removed.set(u.uid, { before: { slm_codes: u.slm_codes, bplus_codes: u.bplus_codes }, after: { slm_codes: next.slm_codes, bplus_codes: next.bplus_codes } });
    return next;
  });
  return { users: out, removed };
}

// สิทธิ์ที่จะใช้คำนวณบนหน้าจอ: ยังไม่เปิดใช้ = จำลองผลหลังเปิด (รวมการเอารหัสซ้ำออก)
function working(db) {
  const cfg = st.loadConfig(db), raw = st.usersOf(db), plan = planned(cfg);
  return { cfg, raw, plan, users: cfg.follow_members ? raw : stripTicks(db, plan, raw).users };
}

function describe(db, u, cfg, users) {
  const { sc, all, allMt, secretary } = cs.accessFor(db, u, cfg, users);
  const active = users.filter(x => x.is_active !== 0);
  const owners = st.codeOwners(active);
  const pool = new Set(sc.uids), own = st.codesOf(u);
  const others = active.filter(x => pool.has(x.uid) && x.uid !== u.uid);
  const owned = new Map();
  for (const [c, o] of owners) (owned.get(o.uid) || owned.set(o.uid, []).get(o.uid)).push(c);
  const visible = new Set(sc.codes);
  // รหัสที่คนในรายชื่อติ๊กไว้แต่ระบุเจ้าของคนเดียวไม่ได้ จึงไม่ตามมาเอง
  const unowned = all ? [] : uniq(others.flatMap(st.codesOf)).filter(c => !owners.has(c) && !visible.has(c));
  return {
    all, all_mt: allMt, codes: all ? [] : sc.codes, secretary_of: secretary,
    people: all ? [] : others.map(x => ({ uid: x.uid, name: x.name, codes: owned.get(x.uid) || [] })),
    // รหัสของคนอื่นที่ติ๊กเพิ่มไว้เองในหน้าจัดการผู้ใช้ (ไม่ได้มาจากการเลือกคน)
    extra: all ? [] : own.filter(c => { const o = owners.get(c); return o && o.uid !== u.uid && !pool.has(o.uid); }),
    unowned,
    no_code: all ? [] : others.filter(x => !(owned.get(x.uid) || []).length && st.isSalesSide(x, cfg.teams)).map(x => x.name),
  };
}

function overview(db) {
  const { cfg, plan, users } = working(db);
  const people = users.filter(isPerson);
  const departments = uniq(people.map(u => u.department || '').filter(Boolean)).sort((a, b) => a.localeCompare(b, 'th'));
  return {
    active: cfg.follow_members, can_rollback: !!cfg.rollback, teams: cfg.teams, departments, dept_defaults: plan.dept_defaults,
    users: people.map(u => {
      const inh = st.inheritedSet(u, plan);
      return { uid: u.uid, name: u.name, role: u.role, department: u.department || '', position: u.position || '', own_codes: st.codesOf(u),
        sales_side: st.isSalesSide(u, cfg.teams), set: plan.scopes[u.uid] || null, inherited: { scope: inh.set.scope, source: inh.source }, result: describe(db, u, plan, users) };
    }),
  };
}

function cleanScope(db, input, { dept = false } = {}) {
  if (!input || !input.scope) return null;
  const scope = String(input.scope);
  if (!(dept ? DEPT_SCOPES : st.SCOPES).includes(scope)) fail('ตัวเลือกสิทธิ์ไม่ถูกต้อง');
  if (!['members', 'teams'].includes(scope)) return { scope };
  const arr = v => uniq((Array.isArray(v) ? v : []).map(String));
  const users = st.usersOf(db), cfg = st.loadConfig(db);
  const uids = new Set(users.map(u => u.uid)), depts = new Set(users.map(u => u.department).filter(Boolean)), teams = new Set(cfg.teams.map(t => t.id));
  const out = { scope, members: arr(input.members), depts: arr(input.depts), teams: arr(input.teams) };
  if (out.members.some(x => !uids.has(x))) fail('มีคนที่เลือกไว้ไม่อยู่ในระบบแล้ว โหลดหน้าใหม่แล้วลองอีกครั้ง');
  if (out.depts.some(x => !depts.has(x))) fail('มีแผนกที่เลือกไว้ไม่อยู่ในระบบแล้ว โหลดหน้าใหม่แล้วลองอีกครั้ง');
  if (out.teams.some(x => !teams.has(x))) fail('มีทีมที่เลือกไว้ไม่อยู่ในระบบแล้ว โหลดหน้าใหม่แล้วลองอีกครั้ง');
  if (scope === 'teams') { if (!out.teams.length) fail('กรุณาเลือกอย่างน้อย 1 ทีม'); return { scope, teams: out.teams }; }
  return out;
}

const userOf = (db, uid) => st.usersOf(db).find(u => u.uid === uid && isPerson(u)) || fail('ไม่พบผู้ใช้', 404);

// ผลของค่าที่กำลังแก้ (ยังไม่บันทึก)
function preview(db, uid, input) {
  userOf(db, uid);
  const { cfg, raw, plan } = working(db);
  const scopes = { ...plan.scopes }, s = cleanScope(db, input);
  if (s) scopes[uid] = s; else delete scopes[uid];
  const next = { ...plan, scopes };
  const users = cfg.follow_members ? raw : stripTicks(db, next, raw).users;
  return describe(db, users.find(u => u.uid === uid), next, users);
}

function store(db, field, key, value, user, action) {
  return tx(db, () => {
    const cfg = st.loadConfig(db), e = editable(cfg);
    const box = { ...e[field] }, before = box[key] || null;
    if (value) box[key] = value; else delete box[key];
    const next = cfg.follow_members ? { ...cfg, [field]: box } : { ...cfg, next: { ...e, [field]: box } };
    st.saveConfig(db, next, user.uid);
    audit(db, user, action, key, { before, after: value, active: cfg.follow_members });
    return { ok: true, active: cfg.follow_members };
  });
}
function setUser(db, uid, input, user) {
  userOf(db, uid);
  const s = cleanScope(db, input);
  if (s?.members) s.members = s.members.filter(x => x !== uid);
  return store(db, 'scopes', uid, s, user, 'SALES_ACCESS_USER');
}
function setDept(db, department, input, user) {
  if (!st.usersOf(db).some(u => u.department === department && department)) fail('ไม่พบแผนก', 404);
  return store(db, 'dept_defaults', department, cleanScope(db, input, { dept: true }), user, 'SALES_ACCESS_DEPT');
}

// ── ตรวจผลก่อนเปิดใช้ ─────────────────────────────────────────────────────────────────────────
// before.codes = ยอดที่หน้าจอแสดงอยู่ (scopeFor) · before.server_all = server ส่งให้ทั้งหมดแม้หน้าจอไม่แสดง
// chains = จำนวนแถวเจ้า Modern Trade ที่เห็น — เปลี่ยนตามรายชื่อลูกทีมด้วย
function snapshot(db, u, cfg, users, rules, map) {
  const { sc, all, allMt } = cs.accessFor(db, u, cfg, users);
  const chains = all ? [] : cs.mtRulesFor(rules, { map }, u.uid, sc.uids, allMt).map(m => `${m.i}${m.credit ? '' : '-'}`);
  const shown = all && (cfg.follow_members || sc.all || u.role === 'service_readonly');
  return { all: shown, server_all: all, all_mt: allMt, codes: shown ? [] : uniq(sc.codes), chains };
}
function plan(db) {
  const cfg = st.loadConfig(db), raw = st.usersOf(db), after = planned(cfg);
  const { users, removed } = stripTicks(db, after, raw);
  const rules = loadCodeMap(db).rules, map = cs.loadPeople(db).map;
  const rows = raw.filter(isPerson).map(u => {
    const b = snapshot(db, u, cfg, raw, rules, map), a = snapshot(db, users.find(x => x.uid === u.uid), after, users, rules, map);
    const diff = (x, y) => (x.all ? [] : (y.all ? [] : y.codes.filter(c => !x.codes.includes(c))));
    const added = diff(b, a), lost = diff(a, b);
    const chainAdd = a.all || b.server_all ? 0 : a.chains.filter(c => !b.chains.includes(c)).length;
    const chainLost = a.all ? 0 : b.all ? 0 : b.chains.filter(c => !a.chains.includes(c)).length;
    const more = (a.all && !b.all) || added.length || chainAdd || (a.all_mt && !b.all_mt && !b.server_all);
    const less = (b.all && !a.all) || lost.length || chainLost || (b.server_all && !a.server_all) || (b.all_mt && !a.all_mt && !a.all);
    return { uid: u.uid, name: u.name, department: u.department || '', kind: more && less ? 'both' : more ? 'more' : less ? 'less' : 'same',
      before: { all: b.all, server_all: b.server_all, codes: b.codes, chains: b.chains.length }, after: { all: a.all, all_mt: a.all_mt, codes: a.codes, chains: a.chains.length }, added, lost, chain_added: chainAdd, chain_lost: chainLost };
  });
  // token ผูกกับสิ่งที่ admin เห็นในรายงาน — ข้อมูลเปลี่ยนระหว่างตรวจ = ต้องตรวจใหม่
  const token = crypto.createHash('sha256').update(JSON.stringify([rows, [...removed]])).digest('hex');
  return { cfg, after, removed, rows, token };
}
function review(db) {
  const { cfg, rows, token, removed } = plan(db);
  if (cfg.follow_members) return { active: true, can_rollback: !!cfg.rollback, activated_at: cfg.rollback?.at || null, rows: cfg.rollback?.report || [] };
  return { active: false, rows, token, cleaned: removed.size };
}

const setCodes = db => db.prepare("UPDATE sc_users SET slm_codes = ?, bplus_codes = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE uid = ?");
function activate(db, token, user) {
  return tx(db, () => {
    const p = plan(db);
    if (p.cfg.follow_members) fail('เปิดใช้ไปแล้ว', 409);
    if (token !== p.token) fail('ข้อมูลผู้ใช้หรือสิทธิ์เปลี่ยนไปหลังจากเปิดหน้านี้ กรุณาตรวจผลใหม่อีกครั้ง', 409);
    const up = setCodes(db);
    for (const [uid, r] of p.removed) up.run(r.after.slm_codes, r.after.bplus_codes, uid);
    st.saveConfig(db, { ...p.after, next: null, rollback: { at: new Date().toISOString(), by: user.uid, scopes: p.cfg.scopes, dept_defaults: p.cfg.dept_defaults, pos_defaults: p.cfg.pos_defaults, codes: Object.fromEntries(p.removed), report: p.rows } }, user.uid);
    // สิทธิ์จริงหลังบันทึกต้องตรงกับรายงานทุกคน ไม่ตรง = ยกเลิกทั้งชุด
    const cfg = st.loadConfig(db), users = st.usersOf(db);
    for (const row of p.rows) {
      const { sc, all } = cs.accessFor(db, users.find(u => u.uid === row.uid), cfg, users);
      if (all !== row.after.all || (!all && !same(uniq(sc.codes), row.after.codes))) fail(`สิทธิ์ของ ${row.name} ไม่ตรงกับรายงาน ระบบยกเลิกการเปิดใช้แล้ว`, 409);
    }
    audit(db, user, 'SALES_ACCESS_ACTIVATE', st.ENTITY, { changed: p.rows.filter(r => r.kind !== 'same').map(r => r.uid), codes: Object.fromEntries(p.removed) });
    return { ok: true, changed: p.rows.filter(r => r.kind !== 'same').length };
  });
}
function rollback(db, user) {
  return tx(db, () => {
    const cfg = st.loadConfig(db), rb = cfg.rollback;
    if (!cfg.follow_members || !rb) fail('ไม่มีค่าเดิมให้ย้อนกลับ', 409);
    const users = new Map(st.usersOf(db).map(u => [u.uid, u])), up = setCodes(db);
    for (const [uid, r] of Object.entries(rb.codes || {})) {
      const u = users.get(uid); if (!u) continue;
      // แก้รหัสหลังเปิดใช้ไปแล้ว = คงที่แก้ไว้ แล้วเติมเฉพาะรหัสที่ถูกเอาออกตอนเปิดใช้
      const back = k => {
        if ((u[k] || null) === (r.after[k] || null)) return r.before[k] || null;
        const gone = listOf(r.before[k]).filter(c => !listOf(r.after[k]).includes(c));
        return uniq([...listOf(u[k]), ...gone]).join(',') || null;
      };
      up.run(back('slm_codes'), back('bplus_codes'), uid);
    }
    // ค่าที่ตั้งไว้หลังเปิดใช้เก็บเป็นค่าเตรียม จะได้ไม่ต้องตั้งใหม่
    st.saveConfig(db, { teams: cfg.teams, scopes: rb.scopes || {}, dept_defaults: rb.dept_defaults || {}, pos_defaults: rb.pos_defaults || {}, follow_members: false, next: { scopes: cfg.scopes, dept_defaults: cfg.dept_defaults, pos_defaults: cfg.pos_defaults } }, user.uid);
    audit(db, user, 'SALES_ACCESS_ROLLBACK', st.ENTITY, { activated_at: rb.at });
    return { ok: true };
  });
}

module.exports = { editable, cleanScope, overview, preview, setUser, setDept, review, activate, rollback };
