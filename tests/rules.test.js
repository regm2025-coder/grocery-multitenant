// Firestore rules tests — run against the LOCAL EMULATOR only (project "demo-grocery-mt").
// Never point these at production. Run:  npm install && npm test
import { test, before, after, beforeEach } from 'node:test';
import fs from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, query, where,
  writeBatch, increment, serverTimestamp, Timestamp,
} from 'firebase/firestore';

const RULES = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
let env;
const EM = (username, shop) => `${username}@${shop}.pos.invalid`;

before(async () => { env = await initializeTestEnvironment({ projectId: 'demo-grocery-mt', firestore: { rules: RULES } }); });
after(async () => { await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); await seed(); });

async function seed() {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore(); const T = Timestamp.now(); const mk = (p, d) => setDoc(doc(db, p), d);
    await mk('admins/root', { createdAt: T });
    for (const s of ['shopa', 'shopb']) await mk(`shops/${s}`, { name: s, active: true, createdAt: T, createdBy: 'root' });
    const member = (s, uid, username, role, active = true) => mk(`shops/${s}/members/${uid}`, {
      username, displayName: username.toUpperCase(), role, active, authEmail: EM(username, s),
      mustChangePassword: false, createdAt: T, createdBy: 'root' });
    await member('shopa', 'mgrA', 'mgra', 'manager');
    await member('shopa', 'casA1', 'cas1', 'cashier');
    await member('shopa', 'casA2', 'cas2', 'cashier');
    await member('shopa', 'casOff', 'off', 'cashier', false);
    await member('shopb', 'mgrB', 'mgrb', 'manager');
    await member('shopb', 'casB', 'casb', 'cashier');
    await mk('shops/shopa/products/p1', { name: 'رز', code: '111', price: 10, qty: 5, active: true });
    await mk('shops/shopa/products/p2', { name: 'سكر', code: '222', price: 4, qty: 20, active: true });
    await mk('shops/shopb/products/pb1', { name: 'شاي', code: '333', price: 8, qty: 9, active: true });
    await mk('shops/shopa/costHistory/h_p1_0', { pid: 'p1', cost: 7, lastAudit: 'seed', by: 'MGRA', uid: 'mgrA', t: T });
    await mk('shops/shopa/saleCosts/s0', { items: { p1: 7 } });
    await mk('shops/shopa/sales/s0', { t: T, uid: 'casA1', by: 'CAS1', items: [{ pid: 'p1', n: 'رز', p: 10, q: 1 }], n: 1, total: 10 });
    await mk('shops/shopa/sales/sP', { t: T, uid: 'casA1', by: 'CAS1', items: [{ pid: 'p2', n: 'سكر', p: 4, q: 3 }], n: 1, total: 12 });
    await mk('shops/shopa/sales/s9', { t: T, uid: 'casA2', by: 'CAS2', items: [{ pid: 'p2', n: 'سكر', p: 4, q: 1 }], n: 1, total: 4 });
  });
}

const as = (uid, username, shop) => env.authenticatedContext(uid, { email: EM(username, shop) }).firestore();
const mgrA = () => as('mgrA', 'mgra', 'shopa');
const mgrB = () => as('mgrB', 'mgrb', 'shopb');
const cas1 = () => as('casA1', 'cas1', 'shopa');
const cas2 = () => as('casA2', 'cas2', 'shopa');
const casOff = () => as('casOff', 'off', 'shopa');
const casB = () => as('casB', 'casb', 'shopb');
const root = () => env.authenticatedContext('root', { email: 'owner@admin.pos.invalid' }).firestore();
const eve = () => env.authenticatedContext('eve', { email: EM('eve', 'shopa') }).firestore();   // signed up, no membership
const anon = () => env.unauthenticatedContext().firestore();
const D = (db, p) => doc(db, p);

// ---- sale batch: sale doc (with total) + one movement and one stock decrement per line (the only way a cashier lowers qty)
function saleBatch(db, saleId, uid, by, lines, over = {}) {
  const b = writeBatch(db);
  const items = over.items ?? lines.map(l => ({ pid: l.pid, n: l.n ?? l.pid, p: l.p, q: l.q }));
  let total = 0; items.forEach(l => { total += l.p * l.q; });
  b.set(D(db, `shops/shopa/sales/${saleId}`), { t: serverTimestamp(), uid, by, items, n: items.length, total: over.total ?? total, ...(over.sale || {}) });
  lines.forEach((l, i) => {
    if (!over.skipMove?.includes(l.pid))
      b.set(D(db, `shops/shopa/stockMoves/${saleId}_${l.pid}`), { pid: l.pid, name: l.n ?? l.pid, delta: -(over.moveQ?.[l.pid] ?? l.q), reason: 'sale', ref: saleId, line: i, by, uid, t: serverTimestamp() });
    if (!over.skipUpdate?.includes(l.pid))
      b.update(D(db, `shops/shopa/products/${l.pid}`), { qty: increment(-(over.dec?.[l.pid] ?? l.q)), lastSale: over.lastSale ?? saleId, lastLine: over.lastLine?.[l.pid] ?? i });
  });
  return b;
}
const P1 = { pid: 'p1', n: 'رز', p: 10 };
const P2 = { pid: 'p2', n: 'سكر', p: 4 };

// ============================ A. outsiders / isolation ============================
test('anonymous: nothing readable or writable', async () => {
  await assertFails(getDoc(D(anon(), 'shops/shopa')));
  await assertFails(getDoc(D(anon(), 'shops/shopa/products/p1')));
  await assertFails(setDoc(D(anon(), 'shops/shopa/products/x'), { name: 'x', price: 1, qty: 1 }));
});
test('signed-up stranger (open sign-up) has no access to any shop', async () => {
  await assertFails(getDoc(D(eve(), 'shops/shopa/products/p1')));
  await assertFails(getDocs(collection(eve(), 'shops/shopa/products')));
  await assertFails(getDoc(D(eve(), 'shops/shopa/sales/s0')));
  await assertFails(getDoc(D(eve(), 'shops/shopa/costHistory/h_p1_0')));
  await assertFails(getDoc(D(eve(), 'shops/shopa')));
});
test('stranger cannot grant themselves a membership', async () => {
  const body = { username: 'eve', displayName: 'Eve', role: 'manager', active: true, authEmail: EM('eve', 'shopa'),
    mustChangePassword: true, createdAt: serverTimestamp(), createdBy: 'eve' };
  await assertFails(setDoc(D(eve(), 'shops/shopa/members/eve'), body));
  await assertFails(setDoc(D(eve(), 'shops/shopa/members/eve'), { ...body, role: 'cashier' }));
});
test('stranger cannot create a shop or an admin doc', async () => {
  await assertFails(setDoc(D(eve(), 'shops/evil'), { name: 'x', active: true, createdAt: serverTimestamp(), createdBy: 'eve' }));
  await assertFails(setDoc(D(eve(), 'admins/eve'), { createdAt: serverTimestamp() }));
});
test('manager of shop A cannot read or write shop B', async () => {
  await assertFails(getDoc(D(mgrA(), 'shops/shopb/products/pb1')));
  await assertFails(getDocs(collection(mgrA(), 'shops/shopb/sales')));
  await assertFails(setDoc(D(mgrA(), 'shops/shopb/products/zz'), { name: 'z', price: 1, qty: 1 }));
  await assertFails(getDoc(D(mgrA(), 'shops/shopb/costHistory/h_p1_0')));
});
test('cashier of shop B cannot read shop A', async () => {
  await assertFails(getDoc(D(casB(), 'shops/shopa/products/p1')));
  await assertFails(getDoc(D(casB(), 'shops/shopa/sales/s0')));
});
test('unknown collections are denied for everyone, super admin included', async () => {
  await assertFails(getDoc(D(root(), 'foo/bar')));
  await assertFails(setDoc(D(mgrA(), 'foo/bar'), { a: 1 }));
});
test('membership is bound to the Auth email (wrong token email = no access)', async () => {
  const wrong = env.authenticatedContext('casA1', { email: 'someone@else.com' }).firestore();
  await assertFails(getDoc(D(wrong, 'shops/shopa/products/p1')));
});

// ============================ B. super admin ============================
test('super admin creates a shop; bad/reserved ids and non-admins are refused', async () => {
  const body = () => ({ name: 'محل جديد', active: true, createdAt: serverTimestamp(), createdBy: 'root' });
  await assertSucceeds(setDoc(D(root(), 'shops/shopc'), body()));
  await assertFails(setDoc(D(root(), 'shops/admin'), body()));
  await assertFails(setDoc(D(root(), 'shops/Shop_C'), body()));
  await assertFails(setDoc(D(root(), 'shops/ab'), body()));
  await assertFails(setDoc(D(mgrA(), 'shops/shopd'), body()));
});
test('super admin can create a MANAGER but not a cashier, in any shop', async () => {
  const m = (role, username) => ({ username, displayName: 'م', role, active: true, authEmail: EM(username, 'shopb'),
    mustChangePassword: true, createdAt: serverTimestamp(), createdBy: 'root' });
  await assertSucceeds(setDoc(D(root(), 'shops/shopb/members/mgrB2'), m('manager', 'mgrb2')));
  await assertFails(setDoc(D(root(), 'shops/shopb/members/c3'), m('cashier', 'c3')));
});
test('super admin is isolated from shop business data', async () => {
  await assertFails(getDoc(D(root(), 'shops/shopa/products/p1')));
  await assertFails(getDocs(collection(root(), 'shops/shopa/sales')));
  await assertFails(getDoc(D(root(), 'shops/shopa/costHistory/h_p1_0')));
  await assertSucceeds(getDoc(D(root(), 'shops/shopa')));
  await assertSucceeds(getDocs(collection(root(), 'shops/shopa/members')));
});
test('only the super admin may list shops (the shop directory)', async () => {
  await assertSucceeds(getDocs(collection(root(), 'shops')));
  await assertFails(getDocs(collection(mgrA(), 'shops')));
  await assertFails(getDocs(collection(cas1(), 'shops')));
  await assertFails(getDocs(collection(eve(), 'shops')));
  await assertFails(getDocs(collection(anon(), 'shops')));
});
test('suspending a shop locks every member out; deleting a shop is impossible', async () => {
  await assertSucceeds(updateDoc(D(root(), 'shops/shopa'), { active: false }));
  await assertFails(getDocs(collection(mgrA(), 'shops/shopa/products')));
  await assertFails(getDocs(collection(cas1(), 'shops/shopa/products')));
  await assertSucceeds(getDoc(D(mgrA(), 'shops/shopa')));           // can still see why
  await assertFails(deleteDoc(D(root(), 'shops/shopa')));
});
test('shop code (doc id) and manager cannot be hijacked: manager cannot edit shop doc', async () => {
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa'), { name: 'x' }));
  await assertFails(updateDoc(D(root(), 'shops/shopa'), { createdBy: 'eve' }));
});
test('admins/{uid} and platform/* are not writable from clients', async () => {
  await assertFails(setDoc(D(root(), 'admins/eve'), { createdAt: serverTimestamp() }));
  await assertFails(setDoc(D(root(), 'platform/migration'), { enabled: true, shopId: 'shopa' }));
  await assertSucceeds(getDoc(D(root(), 'admins/root')));
  await assertFails(getDoc(D(eve(), 'admins/root')));
});

// ============================ C. members / accounts ============================
// manager-side account ops always carry a fresh audit doc (that is what the rules require); each case below
// breaks exactly ONE property, so a failure is attributable.
const newCashier = (shop, username, over = {}) => ({ username, displayName: 'موظف', role: 'cashier', active: true,
  authEmail: EM(username, shop), mustChangePassword: true, createdAt: serverTimestamp(), createdBy: 'mgrA', ...over });
function createMemberBatch(db, shop, id, username, over = {}, o = {}) {
  const aid = o.aid ?? 'ma_' + id, b = writeBatch(db);
  if (!o.noAudit) b.set(D(db, `shops/${shop}/audit/${aid}`), auditDoc(o.kind ?? 'member-create', o.target ?? id, o.audit));
  b.set(D(db, `shops/${shop}/members/${id}`), { ...newCashier(shop, username, over), ...(o.noRef ? {} : { lastAudit: o.lastAudit ?? aid }) });
  return b;
}
function editMemberBatch(db, id, fields, o = {}) {
  const aid = o.aid ?? 'mu_' + id, b = writeBatch(db);
  if (!o.noAudit) b.set(D(db, `shops/shopa/audit/${aid}`), auditDoc(o.kind ?? 'member-update', o.target ?? id, o.audit));
  b.update(D(db, `shops/shopa/members/${id}`), { ...fields, ...(o.noRef ? {} : { lastAudit: o.lastAudit ?? aid }) });
  return b;
}
test('manager creates a cashier with the derived login email AND an audit entry', async () => {
  await assertSucceeds(createMemberBatch(mgrA(), 'shopa', 'n1', 'ali').commit());
  eq(await exists('shops/shopa/audit/ma_n1'), true, 'audit written');
});
test('ACCOUNT CREATION AUDIT IS ENFORCED: no audit / reused / wrong target / wrong kind / no reference = refused', async () => {
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/members/a1'), newCashier('shopa', 'aa')));                              // no audit at all
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'a2', 'ab', {}, { noRef: true }).commit());                       // audit but no lastAudit reference
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'a3', 'ac', {}, { target: 'someone-else' }).commit());            // audit about another account
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'a4', 'ad', {}, { kind: 'member-update' }).commit());             // wrong kind
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'a5', 'ae', {}, { noAudit: true, lastAudit: 'ghost' }).commit()); // audit doc missing
  await assertSucceeds(createMemberBatch(mgrA(), 'shopa', 'a6', 'af', {}, { aid: 'shared' }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'a7', 'ag', {}, { aid: 'shared', noAudit: true }).commit());      // audit id already consumed
});
test('manager cannot create managers, inactive users, wrong emails, extra fields, or users in another shop', async () => {
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n2', 'bb', { role: 'manager' }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n3', 'cc', { active: false }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n4', 'dd', { authEmail: 'd@gmail.com' }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n5', 'ee', { isAdmin: true }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n6', 'Bad Name').commit());
  await assertFails(createMemberBatch(mgrA(), 'shopb', 'n7', 'ff').commit());
});
test('cashier cannot create members or read other members', async () => {
  await assertFails(setDoc(D(cas1(), 'shops/shopa/members/n8'), newCashier('shopa', 'gg')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/members/casA2')));
  await assertFails(getDocs(collection(cas1(), 'shops/shopa/members')));
  await assertSucceeds(getDoc(D(cas1(), 'shops/shopa/members/casA1')));
});
test('manager deactivates a cashier WITH audit: access is cut immediately; reactivation works', async () => {
  await assertSucceeds(editMemberBatch(mgrA(), 'casA1', { active: false }, { aid: 'x1' }).commit());
  await assertFails(getDocs(collection(cas1(), 'shops/shopa/products')));
  await assertSucceeds(editMemberBatch(mgrA(), 'casA1', { active: true }, { aid: 'x2' }).commit());
  await assertSucceeds(getDocs(collection(cas1(), 'shops/shopa/products')));
});
test('ACCOUNT DISABLE/EDIT AUDIT IS ENFORCED: no audit / reused / wrong target / wrong kind / same reference = refused', async () => {
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/members/casA1'), { active: false }));
  await assertFails(editMemberBatch(mgrA(), 'casA1', { active: false }, { noRef: true }).commit());
  await assertFails(editMemberBatch(mgrA(), 'casA1', { active: false }, { target: 'casA2' }).commit());
  await assertFails(editMemberBatch(mgrA(), 'casA1', { active: false }, { kind: 'member-create' }).commit());
  await assertSucceeds(editMemberBatch(mgrA(), 'casA1', { displayName: 'اسم جديد' }, { aid: 'y1' }).commit());
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/members/casA1'), { active: false }));                               // keeps old lastAudit => not fresh
  await assertFails(editMemberBatch(mgrA(), 'casA1', { active: false }, { aid: 'y1', noAudit: true }).commit());        // audit id consumed
  eq((await getDoc(D(mgrA(), 'shops/shopa/members/casA1'))).data().active, true, 'still active');
});
test('deactivated cashier cannot sell', async () => {
  await assertFails(saleBatch(casOff(), 'sx', 'casOff', 'OFF', [{ ...P1, q: 1 }]).commit());
});
test('manager cannot promote a cashier, edit a manager, or edit themselves; nobody deletes members', async () => {
  await assertFails(editMemberBatch(mgrA(), 'casA1', { role: 'manager' }, { aid: 'z1' }).commit());
  await assertFails(editMemberBatch(mgrA(), 'mgrA', { active: false }, { aid: 'z2' }).commit());
  await assertFails(editMemberBatch(mgrA(), 'mgrA', { displayName: 'x' }, { aid: 'z3' }).commit());
  await assertFails(editMemberBatch(mgrA(), 'casA1', { authEmail: 'x@y.z' }, { aid: 'z4' }).commit());
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/members/casA1')));
  await assertFails(deleteDoc(D(root(), 'shops/shopa/members/casA1')));
});
test('manager of B cannot touch members of A', async () => {
  await assertFails(updateDoc(D(mgrB(), 'shops/shopa/members/casA1'), { active: false }));
});
test('cashier can only clear their own mustChangePassword flag', async () => {
  await env.withSecurityRulesDisabled(async (c) => updateDoc(D(c.firestore(), 'shops/shopa/members/casA1'), { mustChangePassword: true }));
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/members/casA1'), { role: 'manager' }));
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/members/casA1'), { active: false, mustChangePassword: false }));
  await assertSucceeds(updateDoc(D(cas1(), 'shops/shopa/members/casA1'), { mustChangePassword: false }));
});

// ============================ D. products + COST / PROFIT separation + audited manager edits ============================
const auditDoc = (kind, target, over = {}) => ({ kind, target, detail: { note: 't' }, by: 'MGRA', uid: 'mgrA', t: serverTimestamp(), ...over });
const mvDoc = (pid, delta, reason, ref, over = {}) => ({ pid, name: pid, delta, reason, ref, by: 'MGRA', uid: 'mgrA', t: serverTimestamp(), ...over });
function editBatch(db, pid, fields, o = {}) {
  const aid = o.aid ?? 'a1'; const b = writeBatch(db);
  b.set(D(db, `shops/shopa/audit/${aid}`), auditDoc(o.kind ?? 'product-edit', o.target ?? pid, o.audit));
  if (o.move) b.set(D(db, `shops/shopa/stockMoves/${aid}_${pid}`), mvDoc(pid, o.move.delta, o.move.reason ?? 'adjust', aid, o.move.over));
  b.update(D(db, `shops/shopa/products/${pid}`), { ...fields, ...(o.noAuditRef ? {} : { lastAudit: o.lastAudit ?? aid }) });
  return b;
}
test('cashier reads products (prices, qty, codes) of own shop', async () => {
  await assertSucceeds(getDocs(collection(cas1(), 'shops/shopa/products')));
  await assertSucceeds(getDocs(query(collection(cas1(), 'shops/shopa/products'), where('code', '==', '111'))));
});
test('CASHIER CANNOT READ COSTS, PROFIT, LEDGER, AUDIT OR RETURNS (any path)', async () => {
  for (const p of ['costHistory/h_p1_0', 'saleCosts/s0', 'stockMoves/x', 'audit/x', 'returns/x', 'saleReturns/x'])
    await assertFails(getDoc(D(cas1(), `shops/shopa/${p}`)));
  for (const c of ['costHistory', 'saleCosts', 'stockMoves', 'audit', 'returns', 'saleReturns'])
    await assertFails(getDocs(collection(cas1(), `shops/shopa/${c}`)));
});
test('the data a cashier CAN read (products, own sales) contains no cost/profit field', async () => {
  const snap = await assertSucceeds(getDocs(collection(cas1(), 'shops/shopa/products')));
  snap.docs.forEach(d => { const k = Object.keys(d.data()).join(','); if (/cost|profit|margin/i.test(k)) throw new Error('leak: ' + k); });
  const ss = await assertSucceeds(getDocs(query(collection(cas1(), 'shops/shopa/sales'), where('uid', '==', 'casA1'))));
  ss.docs.forEach(d => { if (/cost|profit|margin/i.test(JSON.stringify(d.data()))) throw new Error('leak in sale'); });
});
const costEntryDoc = (pid, aid, over = {}) => ({ pid, cost: 3, lastAudit: aid, by: 'MGRA', uid: 'mgrA', t: serverTimestamp(), ...over });
function costBatch(db, pid, aid, o = {}) {
  const b = writeBatch(db);
  if (!o.noAudit) b.set(D(db, `shops/shopa/audit/${aid}`), auditDoc(o.kind ?? 'product-edit', o.target ?? pid, o.audit));
  b.set(D(db, `shops/shopa/costHistory/${o.id ?? aid + '_' + pid}`), costEntryDoc(pid, aid, o.entry)); return b;
}
test('cashier cannot write cost/profit data', async () => {
  await assertFails(setDoc(D(cas1(), 'shops/shopa/costHistory/z_p2'), costEntryDoc('p2', 'z', { by: 'CAS1', uid: 'casA1' })));
  await assertFails(setDoc(D(cas1(), 'shops/shopa/saleCosts/s1'), { items: { p1: 1 } }));
  await assertFails(costBatch(cas1(), 'p2', 'zz').commit());
});
test('COST HISTORY IS APPEND-ONLY: manager adds entries only with a fresh audit; no update, no delete, no rewrite', async () => {
  await assertSucceeds(getDoc(D(mgrA(), 'shops/shopa/costHistory/h_p1_0')));
  await assertSucceeds(costBatch(mgrA(), 'p2', 'c1').commit());
  await assertSucceeds(costBatch(mgrA(), 'p2', 'c1b', { kind: 'stock-adjust' }).commit());
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/costHistory/nope_p2'), costEntryDoc('p2', 'nope')));
  await assertFails(costBatch(mgrA(), 'p2', 'c1', { noAudit: true }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c2', { target: 'p1' }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c3', { kind: 'return' }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c4', { id: 'weird-id' }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c5', { entry: { cost: -1 } }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c6', { entry: { cost: '3' } }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c7', { entry: { by: 'SOMEONE' } }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c8', { entry: { t: Timestamp.now() } }).commit());
  await assertFails(costBatch(mgrA(), 'p2', 'c9', { entry: { extra: 1 } }).commit());
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/costHistory/h_p1_0'), { cost: 1 }));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/costHistory/h_p1_0')));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/costHistory/c1_p2')));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/costHistory/h_p1_0'), costEntryDoc('p1', 'seed', { cost: 1 })));
  await assertFails(deleteDoc(D(root(), 'shops/shopa/costHistory/h_p1_0')));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/saleCosts/s5'), { items: {} }));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/productCosts/p2'), { history: [] }));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/dailyFin/2026-01-02'), { cost: 5 }));
});
test('a product doc can never carry cost/profit fields; creation needs audit (+ opening stock move)', async () => {
  const mk = (id, extra = {}, withMove = true) => { const db = mgrA(); const b = writeBatch(db); const a = 'ca' + id;
    b.set(D(db, `shops/shopa/audit/${a}`), auditDoc('product-create', id));
    if (withMove) b.set(D(db, `shops/shopa/stockMoves/${a}_${id}`), mvDoc(id, 3, 'initial', a));
    b.set(D(db, `shops/shopa/products/${id}`), { name: 'جديد', price: 5, qty: 3, active: true, code: '999', lastAudit: a, ...extra }); return b; };
  await assertSucceeds(mk('n1').commit());
  await assertFails(mk('n2', { cost: 3 }).commit());
  await assertFails(mk('n3', { profit: 2 }).commit());
  await assertFails(mk('n4', { qty: -1 }).commit());
  await assertFails(mk('n5', { price: 'x' }).commit());
  await assertFails(mk('n6', {}, false).commit());                        // opening stock without a movement record
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/products/n7'), { name: 'x', price: 1, qty: 1 }));   // no audit at all
  await assertFails(editBatch(mgrA(), 'p1', { cost: 7 }).commit());
});
test('cashier cannot create, rename, reprice or delete products, nor touch qty directly', async () => {
  await assertFails(setDoc(D(cas1(), 'shops/shopa/products/n1'), { name: 'x', price: 1, qty: 1 }));
  for (const f of [{ price: 1 }, { name: 'x' }, { qty: 100 }, { qty: increment(-1) }, { qty: increment(-1), lastSale: 'ghost' }, { qty: increment(-1), lastSale: 'ghost', lastLine: 0 }])
    await assertFails(updateDoc(D(cas1(), 'shops/shopa/products/p1'), f));
  await assertFails(deleteDoc(D(cas1(), 'shops/shopa/products/p1')));
  await assertFails(editBatch(cas1(), 'p1', { price: 1 }).commit());      // even with an audit doc: cashiers cannot write audit
});
test('manager edits price/stock only with audit; stock change also needs a matching movement', async () => {
  await assertSucceeds(editBatch(mgrA(), 'p1', { price: 11, updatedAt: serverTimestamp() }).commit());
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/products/p1'), { price: 12 }));                                   // no audit
  await assertFails(editBatch(mgrA(), 'p1', { qty: 50 }, { aid: 'q1', kind: 'stock-adjust' }).commit());              // no movement
  await assertFails(editBatch(mgrA(), 'p1', { qty: 50 }, { aid: 'q2', kind: 'stock-adjust', move: { delta: 10 } }).commit());   // wrong delta
  await assertFails(editBatch(mgrA(), 'p1', { qty: 50 }, { aid: 'q3', kind: 'product-edit', move: { delta: 45 } }).commit());   // wrong audit kind
  await assertFails(editBatch(mgrA(), 'p1', { qty: 50 }, { aid: 'q4', kind: 'stock-adjust', move: { delta: 45 }, audit: {}, target: 'p2' }).commit());  // audit about another product
  await assertSucceeds(editBatch(mgrA(), 'p1', { qty: 50 }, { aid: 'q5', kind: 'stock-adjust', move: { delta: 45, reason: 'restock' } }).commit());
  await assertFails(editBatch(mgrA(), 'p1', { qty: 60 }, { aid: 'q5', kind: 'stock-adjust', move: { delta: 10 } }).commit());   // audit id reuse
  await assertFails(editBatch(mgrA(), 'p1', { price: 9, lastSale: 'x' }, { aid: 'q6' }).commit());                   // cannot forge sale markers
});
test('audit identity and time cannot be forged; audit and ledger are append-only', async () => {
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/audit/f1'), auditDoc('product-edit', 'p1', { by: 'SOMEONE' })));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/audit/f2'), auditDoc('product-edit', 'p1', { uid: 'casA1' })));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/audit/f3'), auditDoc('product-edit', 'p1', { t: Timestamp.now() })));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/audit/f4'), auditDoc('made-up-kind', 'p1')));
  await assertSucceeds(setDoc(D(mgrA(), 'shops/shopa/audit/f5'), auditDoc('product-edit', 'p1')));
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/audit/f5'), { kind: 'return' }));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/audit/f5')));
  await assertSucceeds(getDoc(D(mgrA(), 'shops/shopa/audit/f5')));
  await assertFails(getDoc(D(mgrB(), 'shops/shopa/audit/f5')));
});
test('manager deletes a product only with a del_<id> audit doc', async () => {
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/products/p2')));
  const dbd = mgrA(); const b = writeBatch(dbd); b.set(D(dbd, 'shops/shopa/audit/del_p2'), auditDoc('product-delete', 'p2')); b.delete(D(dbd, 'shops/shopa/products/p2'));
  await assertSucceeds(b.commit());
});

// ============================ E. sales + stock (multi-device) ============================
const qtyOf = async (pid) => { let q; await env.withSecurityRulesDisabled(async (c) => { q = (await getDoc(D(c.firestore(), `shops/shopa/products/${pid}`))).data().qty; }); return q; };
const exists = async (path) => { let e; await env.withSecurityRulesDisabled(async (c) => { e = (await getDoc(D(c.firestore(), path))).exists(); }); return e; };
function eq(a, b, m) { if (a !== b) throw new Error(`${m ?? 'value'}: expected ${b}, got ${a}`); }

test('SUCCESSFUL SALE: sale doc (with verified total) + movement + atomic stock decrement + traces', async () => {
  await assertSucceeds(saleBatch(cas1(), 'sA', 'casA1', 'CAS1', [{ ...P1, q: 2 }, { ...P2, q: 3 }]).commit());
  eq(await qtyOf('p1'), 3, 'p1 qty'); eq(await qtyOf('p2'), 17, 'p2 qty');
  eq(await exists('shops/shopa/stockMoves/sA_p1'), true, 'move p1'); eq(await exists('shops/shopa/stockMoves/sA_p2'), true, 'move p2');
  const s = await assertSucceeds(getDoc(D(cas1(), 'shops/shopa/sales/sA'))); eq(s.data().total, 32, 'total'); eq(s.data().n, 2, 'n');
});
test('SALE LARGER THAN STOCK is refused as a whole (nothing written)', async () => {
  await assertFails(saleBatch(cas1(), 'sBig', 'casA1', 'CAS1', [{ ...P1, q: 6 }]).commit());          // stock is 5
  await assertFails(saleBatch(cas1(), 'sBig2', 'casA1', 'CAS1', [{ ...P2, q: 2 }, { ...P1, q: 6 }]).commit());   // 2nd line oversells -> whole batch fails
  eq(await qtyOf('p1'), 5, 'p1 unchanged'); eq(await qtyOf('p2'), 20, 'p2 unchanged (atomic)');
  eq(await exists('shops/shopa/sales/sBig2'), false, 'no sale doc'); eq(await exists('shops/shopa/stockMoves/sBig2_p2'), false, 'no move doc');
});
test('TWO CONCURRENT SALES of the same product: never oversold, exactly one wins the last units', async () => {
  const r = await Promise.allSettled([
    saleBatch(cas1(), 'cc1', 'casA1', 'CAS1', [{ ...P1, q: 3 }]).commit(),
    saleBatch(cas2(), 'cc2', 'casA2', 'CAS2', [{ ...P1, q: 3 }]).commit()]);
  eq(r.filter(x => x.status === 'fulfilled').length, 1, 'winners'); eq(await qtyOf('p1'), 2, 'stock after');
  await assertSucceeds(saleBatch(cas2(), 'cc3', 'casA2', 'CAS2', [{ ...P1, q: 2 }]).commit());          // 2 -> 0
  await assertFails(saleBatch(cas1(), 'cc4', 'casA1', 'CAS1', [{ ...P1, q: 1 }]).commit());             // 0 -> -1
  eq(await qtyOf('p1'), 0, 'never negative');
});
test('PRICE CHANGE FROM THE BROWSER: cashier cannot edit a product price; a sale line with another price is refused', async () => {
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/products/p1'), { price: 1 }));
  await assertFails(saleBatch(cas1(), 'pr1', 'casA1', 'CAS1', [{ ...P1, p: 1, q: 1 }]).commit());       // total consistent with forged price, still refused
  await assertFails(saleBatch(cas1(), 'pr2', 'casA1', 'CAS1', [{ ...P1, p: 100, q: 1 }]).commit());
  eq(await qtyOf('p1'), 5, 'stock unchanged');
});
test('FORGED INVOICE TOTAL is refused (lower, higher, negative, wrong type)', async () => {
  await assertFails(saleBatch(cas1(), 'tf1', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { total: 5 }).commit());
  await assertFails(saleBatch(cas1(), 'tf2', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { total: 25 }).commit());
  await assertFails(saleBatch(cas1(), 'tf3', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { total: -20 }).commit());
  await assertFails(saleBatch(cas1(), 'tf4', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { total: '20' }).commit());
  await assertFails(saleBatch(cas1(), 'tf5', 'casA1', 'CAS1', [{ ...P1, q: 2 }, { ...P2, q: 1 }], { total: 20 }).commit());   // forgot a line
  await assertSucceeds(saleBatch(cas1(), 'tf6', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { total: 20 }).commit());               // the honest one
});
test('PHANTOM / MISMATCHED LINES: every sale line needs a matching stock decrement AND movement', async () => {
  await assertFails(saleBatch(cas1(), 'ph1', 'casA1', 'CAS1', [{ ...P1, q: 1 }, { ...P2, q: 1 }], { skipUpdate: ['p2'] }).commit());   // line without decrement
  await assertFails(saleBatch(cas1(), 'ph2', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { skipMove: ['p1'] }).commit());                    // decrement without movement
  await assertFails(saleBatch(cas1(), 'ph3', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { dec: { p1: 1 } }).commit());                      // decrement != line qty
  await assertFails(saleBatch(cas1(), 'ph4', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { dec: { p1: 3 } }).commit());
  await assertFails(saleBatch(cas1(), 'ph5', 'casA1', 'CAS1', [{ ...P1, q: 2 }], { moveQ: { p1: 1 } }).commit());                    // movement != line qty
  await assertFails(saleBatch(cas1(), 'ph6', 'casA1', 'CAS1', [{ ...P1, q: 1 }, { ...P1, q: 1 }]).commit());                         // same product on two lines
  await assertFails(saleBatch(cas1(), 'ph7', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { lastLine: { p1: 3 } }).commit());                 // pointing at the wrong line
  eq(await qtyOf('p1'), 5, 'stock unchanged');
});
test('RESENDING THE SAME SALE: second commit is refused, stock decremented once', async () => {
  await assertSucceeds(saleBatch(cas1(), 'sR', 'casA1', 'CAS1', [{ ...P1, q: 1 }]).commit());
  await assertFails(saleBatch(cas1(), 'sR', 'casA1', 'CAS1', [{ ...P1, q: 1 }]).commit());
  eq(await qtyOf('p1'), 4, 'decremented once');
  const dbc = cas1(); const b = writeBatch(dbc); b.update(D(dbc, 'shops/shopa/products/p1'), { qty: increment(-1), lastSale: 'sR', lastLine: 0 });
  await assertFails(b.commit());                                                                                                    // replay of an old sale id on the product only
  const dbc2 = cas1(); const b2 = writeBatch(dbc2); b2.update(D(dbc2, 'shops/shopa/products/p1'), { qty: increment(-1), lastSale: 's0', lastLine: 0 });
  await assertFails(b2.commit());                                                                                                    // seeded sale s0
  eq(await qtyOf('p1'), 4, 'still once');
});
test('FAILURE IN THE MIDDLE OF A SALE leaves no partial state (atomic batch); retry with the same id then succeeds', async () => {
  await assertFails(saleBatch(cas1(), 'mid', 'casA1', 'CAS1', [{ ...P1, q: 1 }, { ...P2, q: 1 }], { dec: { p2: 99 } }).commit());
  eq(await qtyOf('p1'), 5, 'p1 untouched'); eq(await qtyOf('p2'), 20, 'p2 untouched'); eq(await exists('shops/shopa/sales/mid'), false, 'no sale doc');
  await assertSucceeds(saleBatch(cas1(), 'mid', 'casA1', 'CAS1', [{ ...P1, q: 1 }, { ...P2, q: 1 }]).commit());      // same id is still free
  eq(await qtyOf('p1'), 4, 'p1'); eq(await qtyOf('p2'), 19, 'p2');
});
test('sale validation: uid, by, server time, extra fields (cost), empty items, malformed lines', async () => {
  await assertFails(saleBatch(cas1(), 'v1', 'casA2', 'CAS1', [{ ...P1, q: 1 }]).commit());
  await assertFails(saleBatch(cas1(), 'v2', 'casA1', 'WRONG', [{ ...P1, q: 1 }]).commit());
  await assertFails(saleBatch(cas1(), 'v3', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { sale: { t: Timestamp.now() } }).commit());
  await assertFails(saleBatch(cas1(), 'v4', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { sale: { cost: 7 } }).commit());
  await assertFails(setDoc(D(cas1(), 'shops/shopa/sales/v5'), { t: serverTimestamp(), uid: 'casA1', by: 'CAS1', items: [], n: 0, total: 0 }));
  await assertFails(saleBatch(cas1(), 'v6', 'casA1', 'CAS1', [{ ...P1, q: 0 }]).commit());
  await assertFails(saleBatch(cas1(), 'v7', 'casA1', 'CAS1', [{ ...P1, q: 1.5 }]).commit());
  await assertFails(saleBatch(cas1(), 'v8', 'casA1', 'CAS1', [{ ...P1, q: -1 }]).commit());
  await assertFails(saleBatch(cas1(), 'v9', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { items: [{ pid: 'p1', n: 'x', p: 10, q: 1, c: 7 }] }).commit());   // cost smuggled in a line
});
test('basket limit: sizes 1..6 are accepted (reports the first failing size), 7 is refused', async () => {
  await env.withSecurityRulesDisabled(async (c) => {
    const adm = c.firestore();
    for (let i = 0; i < 8; i++) await setDoc(D(adm, `shops/shopa/products/b${i}`), { name: `b${i}`, price: 2, qty: 10, active: true });
  });
  const lines = (n) => Array.from({ length: n }, (_, i) => ({ pid: `b${i}`, n: `b${i}`, p: 2, q: 1 }));
  const report = [];
  for (let n = 1; n <= 6; n++) {
    try { await assertSucceeds(saleBatch(cas1(), 'bk' + n, 'casA1', 'CAS1', lines(n)).commit()); report.push(`${n}:ok`); }
    catch (e) { report.push(`${n}:FAIL(${String(e.message).replace(/\s+/g, ' ').slice(0, 200)})`); }
  }
  console.log('BASKET REPORT ' + report.join(' | '));
  if (report.some(x => x.includes('FAIL'))) throw new Error('basket sizes: ' + report.join(' | '));
  await assertFails(saleBatch(cas1(), 'seven', 'casA1', 'CAS1', lines(7)).commit());
});
test('CROSS-SHOP: a cashier/manager cannot sell into, or read sales/ledger of, another shop', async () => {
  await assertFails(saleBatch(casB(), 'x1', 'casB', 'CASB', [{ ...P1, q: 1 }]).commit());               // B's cashier against shop A paths
  await assertFails(saleBatch(mgrB(), 'x2', 'mgrB', 'MGRB', [{ ...P1, q: 1 }]).commit());
  await assertFails(getDoc(D(casB(), 'shops/shopa/sales/s0')));
  await assertFails(getDocs(collection(mgrB(), 'shops/shopa/stockMoves')));
  await assertFails(getDocs(collection(mgrB(), 'shops/shopa/audit')));
  await assertFails(getDocs(collection(mgrB(), 'shops/shopa/returns')));
  eq(await qtyOf('p1'), 5, 'untouched');
});
test('cashier reads only their own sales; manager reads all; other shops denied', async () => {
  await assertSucceeds(getDoc(D(cas1(), 'shops/shopa/sales/s0')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/sales/s9')));
  await assertSucceeds(getDocs(query(collection(cas1(), 'shops/shopa/sales'), where('uid', '==', 'casA1'))));
  await assertFails(getDocs(collection(cas1(), 'shops/shopa/sales')));
  await assertFails(getDocs(query(collection(cas1(), 'shops/shopa/sales'), where('uid', '==', 'casA2'))));
  await assertSucceeds(getDocs(collection(mgrA(), 'shops/shopa/sales')));
  await assertFails(getDocs(collection(mgrB(), 'shops/shopa/sales')));
});
test('sales, movements and returns are immutable for everyone', async () => {
  for (const who of [cas1(), mgrA()]) {
    await assertFails(updateDoc(D(who, 'shops/shopa/sales/s0'), { total: 1 }));
    await assertFails(deleteDoc(D(who, 'shops/shopa/sales/s0')));
  }
  await assertSucceeds(saleBatch(cas1(), 'imm', 'casA1', 'CAS1', [{ ...P1, q: 1 }]).commit());
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/stockMoves/imm_p1'), { delta: -9 }));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/stockMoves/imm_p1')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/stockMoves/imm_p1')));
  await assertSucceeds(getDoc(D(mgrA(), 'shops/shopa/stockMoves/imm_p1')));
});
test('movement docs cannot be forged on their own (no sale, wrong user, wrong sign)', async () => {
  await assertFails(setDoc(D(cas1(), 'shops/shopa/stockMoves/zz_p1'), { pid: 'p1', name: 'x', delta: -1, reason: 'sale', ref: 'zz', line: 0, by: 'CAS1', uid: 'casA1', t: serverTimestamp() }));
  await assertFails(setDoc(D(cas1(), 'shops/shopa/stockMoves/zz_p1'), { pid: 'p1', name: 'x', delta: 5, reason: 'restock', ref: 'zz', by: 'CAS1', uid: 'casA1', t: serverTimestamp() }));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/stockMoves/zz_p1'), { pid: 'p1', name: 'x', delta: 5, reason: 'restock', ref: 'zz', by: 'MGRA', uid: 'mgrA', t: serverTimestamp() }));   // no audit doc
});
test('manager can also sell through the same batch', async () => {
  await assertSucceeds(saleBatch(mgrA(), 'mS', 'mgrA', 'MGRA', [{ ...P2, q: 2 }]).commit());
});

test('TWO UPDATES OF THE SAME PRODUCT IN ONE BATCH cannot double-decrement / double-return / double-adjust', async () => {
  const dbc = cas1(); const b = saleBatch(dbc, 'dd1', 'casA1', 'CAS1', [{ ...P1, q: 1 }]);
  b.update(D(dbc, 'shops/shopa/products/p1'), { qty: increment(-1), lastSale: 'dd1', lastLine: 0 });     // second decrement, same sale id
  await assertFails(b.commit()); eq(await qtyOf('p1'), 5, 'p1 untouched');
  const dbm = mgrA(); const r = returnBatch(dbm, 'dr1'); r.update(D(dbm, 'shops/shopa/products/p1'), { qty: increment(1), lastReturn: 'dr1' });
  await assertFails(r.commit()); eq(await qtyOf('p1'), 5, 'p1 untouched by double return');
  const dba = mgrA(); const a = editBatch(dba, 'p1', { qty: 10 }, { aid: 'da1', kind: 'stock-adjust', move: { delta: 5 } });
  a.update(D(dba, 'shops/shopa/products/p1'), { qty: 15, lastAudit: 'da1' });
  await assertFails(a.commit()); eq(await qtyOf('p1'), 5, 'p1 untouched by double adjust');
});
test('a manager cannot pre-seed sale/return markers on a new product, nor reuse a del_ audit', async () => {
  const mk = (id, extra) => { const db = mgrA(); const b = writeBatch(db); const a = 'sa' + id;
    b.set(D(db, `shops/shopa/audit/${a}`), auditDoc('product-create', id));
    b.set(D(db, `shops/shopa/products/${id}`), { name: 'x', price: 1, qty: 0, active: true, lastAudit: a, ...extra }); return b; };
  await assertFails(mk('sd1', { lastSale: 'X', lastLine: 0 }).commit());
  await assertFails(mk('sd2', { lastReturn: 'R' }).commit());
  await assertSucceeds(mk('sd3', {}).commit());
  await env.withSecurityRulesDisabled(async (c) => setDoc(D(c.firestore(), 'shops/shopa/audit/del_p2'), auditDoc('product-delete', 'p2')));
  const db = mgrA(); const b = writeBatch(db); b.set(D(db, 'shops/shopa/audit/del_p2'), auditDoc('product-delete', 'p2')); b.delete(D(db, 'shops/shopa/products/p2'));
  await assertFails(b.commit());                                                                             // stale del_ audit
});
test('ids with a slash are refused (path injection)', async () => {
  await assertFails(setDoc(D(cas1(), 'shops/shopa/sales/sl1'), { t: serverTimestamp(), uid: 'casA1', by: 'CAS1', items: [{ pid: 'p1/x', n: 'x', p: 10, q: 1 }], n: 1, total: 10 }));
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/products/p1'), { qty: increment(-1), lastSale: 'a/b', lastLine: 0 }));
});

// ============================ G. returns (manager only) ============================
function returnBatch(db, rid, o = {}) {
  const saleId = o.saleId ?? 's0', pid = o.pid ?? 'p1', line = o.line ?? 0, q = o.q ?? 1, prev = o.prev ?? 0, price = o.price ?? 10, b = writeBatch(db);
  b.set(D(db, `shops/shopa/returns/${rid}`), { saleId, pid, line, q, amount: o.amount ?? q * price, reason: 'تالف', by: 'MGRA', uid: 'mgrA', t: serverTimestamp(), ...(o.ret || {}) });
  b.set(D(db, `shops/shopa/saleReturns/${saleId}_${pid}`), { saleId, pid, line, q: prev + q, lastReturn: rid, ...(o.sr || {}) });
  if (!o.skipMove) b.set(D(db, `shops/shopa/stockMoves/${rid}_${pid}`), { pid, name: pid, delta: o.delta ?? q, reason: 'return', ref: rid, by: 'MGRA', uid: 'mgrA', t: serverTimestamp() });
  b.set(D(db, `shops/shopa/audit/${rid}`), { kind: 'return', target: saleId, detail: { q }, by: 'MGRA', uid: 'mgrA', t: serverTimestamp() });
  b.update(D(db, `shops/shopa/products/${pid}`), { qty: increment(o.inc ?? q), lastReturn: rid });
  return b;
}
test('RETURN: manager returns an item; stock goes back up; return, counter, movement and audit are written', async () => {
  await assertSucceeds(returnBatch(mgrA(), 'r1').commit());
  eq(await qtyOf('p1'), 6, 'qty after return');
  for (const p of ['returns/r1', 'saleReturns/s0_p1', 'stockMoves/r1_p1', 'audit/r1']) eq(await exists(`shops/shopa/${p}`), true, p);
});
test('RETURN permissions: a cashier cannot return, even their own sale; nor can another shop\'s manager', async () => {
  const asCashier = (db) => { const b = writeBatch(db);
    b.set(D(db, 'shops/shopa/returns/rc'), { saleId: 's0', pid: 'p1', line: 0, q: 1, amount: 10, reason: 'x', by: 'CAS1', uid: 'casA1', t: serverTimestamp() });
    b.set(D(db, 'shops/shopa/saleReturns/s0_p1'), { saleId: 's0', pid: 'p1', line: 0, q: 1, lastReturn: 'rc' });
    b.set(D(db, 'shops/shopa/stockMoves/rc_p1'), { pid: 'p1', name: 'x', delta: 1, reason: 'return', ref: 'rc', by: 'CAS1', uid: 'casA1', t: serverTimestamp() });
    b.update(D(db, 'shops/shopa/products/p1'), { qty: increment(1), lastReturn: 'rc' }); return b; };
  await assertFails(asCashier(cas1()).commit());
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/products/p1'), { qty: increment(1), lastReturn: 'rc' }));
  await assertFails(returnBatch(mgrB(), 'rB').commit());
  eq(await qtyOf('p1'), 5, 'unchanged');
});
test('RETURN limits: cannot exceed the sold quantity (single or cumulative), no replay, no forged amount/line/delta', async () => {
  await assertFails(returnBatch(mgrA(), 'o1', { q: 2 }).commit());                                           // s0 sold 1 of p1
  await assertSucceeds(returnBatch(mgrA(), 'o2', { saleId: 'sP', pid: 'p2', price: 4, q: 1 }).commit());     // sP sold 3 of p2
  await assertSucceeds(returnBatch(mgrA(), 'o3', { saleId: 'sP', pid: 'p2', price: 4, q: 1, prev: 1 }).commit());
  await assertFails(returnBatch(mgrA(), 'o4', { saleId: 'sP', pid: 'p2', price: 4, q: 2, prev: 2 }).commit()); // 2+2 > 3
  await assertFails(returnBatch(mgrA(), 'o5', { saleId: 'sP', pid: 'p2', price: 4, q: 1, prev: 0 }).commit()); // stale counter (really 2 already)
  await assertSucceeds(returnBatch(mgrA(), 'o6', { saleId: 'sP', pid: 'p2', price: 4, q: 1, prev: 2 }).commit());
  await assertFails(returnBatch(mgrA(), 'o7', { saleId: 'sP', pid: 'p2', price: 4, q: 1, prev: 3 }).commit()); // all 3 already returned
  eq(await qtyOf('p2'), 23, 'p2 = 20 + 3');
  await assertFails(returnBatch(mgrA(), 'o2', { saleId: 's0', q: 1 }).commit());                             // reusing a return id
  await assertFails(returnBatch(mgrA(), 'f1', { amount: 99 }).commit());                                     // refund forged
  await assertFails(returnBatch(mgrA(), 'f2', { line: 1 }).commit());                                        // line does not exist
  await assertFails(returnBatch(mgrA(), 'f3', { pid: 'p2', price: 4 }).commit());                            // p2 is not on s0 line 0
  await assertFails(returnBatch(mgrA(), 'f4', { inc: 5 }).commit());                                         // stock raised by more than returned
  await assertFails(returnBatch(mgrA(), 'f5', { delta: 5 }).commit());                                       // movement != returned qty
  await assertFails(returnBatch(mgrA(), 'f6', { skipMove: true }).commit());                                 // no movement record
  await assertFails(returnBatch(mgrA(), 'f7', { ret: { by: 'SOMEONE' } }).commit());                         // forged identity
  eq(await qtyOf('p1'), 5, 'p1 untouched by all refused attempts');
});
test('CONCURRENT RETURNS of the same sale line: the cumulative cap holds, only one wins', async () => {
  const r = await Promise.allSettled([
    returnBatch(mgrA(), 'cr1', { saleId: 'sP', pid: 'p2', price: 4, q: 2 }).commit(),
    returnBatch(mgrA(), 'cr2', { saleId: 'sP', pid: 'p2', price: 4, q: 2 }).commit()]);
  eq(r.filter(x => x.status === 'fulfilled').length, 1, 'winners'); eq(await qtyOf('p2'), 22, 'p2 = 20 + 2 (not 24)');
  await assertSucceeds(returnBatch(mgrA(), 'cr3', { saleId: 'sP', pid: 'p2', price: 4, q: 1, prev: 2 }).commit());
  await assertFails(returnBatch(mgrA(), 'cr4', { saleId: 'sP', pid: 'p2', price: 4, q: 1, prev: 3 }).commit());
});
test('direct stock increase by the manager without an audit/return trail is refused', async () => {
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/products/p1'), { qty: increment(10) }));
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/products/p1'), { qty: increment(10), lastReturn: 'ghost' }));
});

// ============================ F. migration window ============================
const legacySale = () => ({ t: Timestamp.fromMillis(1700000000000), uid: 'casA1', by: 'hus', items: { p1: { n: 'رز', p: 10, q: 1 } }, total: 10, legacy: true });
test('migration is CLOSED by default: nobody can write historical data', async () => {
  await assertFails(setDoc(D(root(), 'shops/shopa/sales/L1'), legacySale()));
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/sales/L1'), legacySale()));
});
test('migration open for shop A only, super admin only; closing it re-locks', async () => {
  await env.withSecurityRulesDisabled(async (c) => setDoc(D(c.firestore(), 'platform/migration'), { enabled: true, shopId: 'shopa' }));
  await assertSucceeds(setDoc(D(root(), 'shops/shopa/sales/L1'), legacySale()));
  await assertSucceeds(setDoc(D(root(), 'shops/shopa/saleCosts/L1'), { items: { p1: 7 } }));
  await assertSucceeds(setDoc(D(root(), 'shops/shopa/costHistory/h_p9_0'), { pid: 'p9', cost: 3, t: Timestamp.now() }));
  await assertSucceeds(setDoc(D(root(), 'shops/shopa/products/p9'), { name: 'قديم', price: 3, qty: 4 }));
  await assertSucceeds(setDoc(D(root(), 'shops/shopa/sales/L1'), legacySale()));                 // idempotent re-run
  await assertFails(setDoc(D(root(), 'shops/shopb/sales/L1'), legacySale()));                    // wrong shop
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/sales/L2'), legacySale()));                    // not super admin
  await assertFails(setDoc(D(root(), 'shops/shopa/members/zz'), { username: 'zz' }));            // members are never in the window
  await assertFails(deleteDoc(D(root(), 'shops/shopa/sales/L1')));
  await env.withSecurityRulesDisabled(async (c) => setDoc(D(c.firestore(), 'platform/migration'), { enabled: false, shopId: 'shopa' }));
  await assertFails(setDoc(D(root(), 'shops/shopa/sales/L3'), legacySale()));
});
