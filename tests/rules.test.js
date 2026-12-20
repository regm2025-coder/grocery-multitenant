// Firestore rules tests — run against the LOCAL EMULATOR only (project "demo-grocery-mt").
// Never point these at production. Run:  npm install && npm test
import { test, before, after, beforeEach } from 'node:test';
import fs from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, query, where,
  writeBatch, increment, serverTimestamp, Timestamp, orderBy, limit, startAfter,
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
    await member('shopa', 'casLeg', 'leg', 'cashier');
    await member('shopb', 'mgrB', 'mgrb', 'manager');
    await member('shopb', 'casB', 'casb', 'cashier');
    const perm = (s, uid, o = {}) => mk(`shops/${s}/perms/${uid}`, { cash: true, credit: false, customersEdit: false, customersView: false,
      payments: false, profits: false, reports: false, closeAccount: false, ...o });
    await perm('shopa', 'casA1'); await perm('shopa', 'casA2'); await perm('shopa', 'casOff'); await perm('shopa', 'casLeg'); await perm('shopb', 'casB');
    const shift = (shop, uid, by) => Promise.all([
      mk(`shops/${shop}/shifts/sh_${uid}`, { uid, by, openingCash: 100, cashSales: 0, status: 'open', openedAt: T, ...(uid === 'casLeg' ? {} : { v: 2 }) }),
      updateDoc(doc(db, `shops/${shop}/members/${uid}`), { activeShiftId: `sh_${uid}` })
    ]);
    await shift('shopa', 'casA1', 'CAS1'); await shift('shopa', 'casA2', 'CAS2');
    await shift('shopa', 'casOff', 'OFF'); await shift('shopa', 'casLeg', 'LEG'); await shift('shopb', 'casB', 'CASB');
    const cust = (id, o = {}, bal = 0) => Promise.all([
      mk(`shops/shopa/customers/${id}`, { name: 'عميل ' + id, creditEnabled: true, closed: false, updatedAt: T, createdAt: T, ...o }),
      mk(`shops/shopa/customerAccounts/${id}`, { balance: bal, lastEntry: 'seed' })]);
    await cust('k1', {}, 50); await cust('k0'); await cust('kNo', { creditEnabled: false }); await cust('kClosed', { closed: true });
    await mk('shops/shopa/ledger/seed', { cid: 'k1', type: 'credit', amount: 50, ref: 'sOld', by: 'CAS1', uid: 'casA1', t: T });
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
const casLeg = () => as('casLeg', 'leg', 'shopa');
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
  const tot = over.total ?? total;
  const cashier = uid.startsWith('cas');
  const shiftId = over.shiftId ?? (cashier ? `sh_${uid}` : null);
  const shiftFields = cashier ? { shiftId } : {};
  b.set(D(db, `shops/shopa/sales/${saleId}`), { t: serverTimestamp(), uid, by, items, n: items.length, total: tot, pay: 'cash', ...shiftFields, ...(over.sale || {}) });
  if (cashier && !over.credit && !over.noShiftUpdate && shiftId !== 'sh_casLeg')   // cash sale: the shift counter moves in the SAME batch
    b.update(D(db, `shops/shopa/shifts/${shiftId}`), { cashSales: increment(over.shiftDelta ?? tot), lastSale: over.shiftLast ?? saleId });
  if (over.credit) {   // credit sale: sale.pay='credit' + ledger entry + account balance, all in the same batch
    const cid = over.credit;
    b.set(D(db, `shops/shopa/sales/${saleId}`), { t: serverTimestamp(), uid, by, items, n: items.length, total: tot, pay: 'credit', cid, ...shiftFields, ...(over.sale || {}) });
    if (!over.noLedger) b.set(D(db, `shops/shopa/ledger/c_${saleId}`), { cid, type: 'credit', amount: over.ledgerAmt ?? tot, ref: saleId, by, uid, t: serverTimestamp() });
    if (!over.noAccount) b.update(D(db, `shops/shopa/customerAccounts/${cid}`), { balance: increment(over.balDelta ?? tot), lastEntry: `c_${saleId}` });
  }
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
  if (!o.noPerms) b.set(D(db, `shops/${shop}/perms/${id}`), { cash: true, credit: false, customersEdit: false, customersView: false,
    payments: false, profits: false, reports: false, closeAccount: false, ...(o.perms || {}) });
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
  eq(s.data().shiftId, 'sh_casA1', 'sale shift link');
  const sh = await assertSucceeds(getDoc(D(cas1(), 'shops/shopa/shifts/sh_casA1'))); eq(sh.data().cashSales, 32, 'server-kept shift counter = verified sale total'); eq(sh.data().lastSale, 'sA');
});

test('CASHIER SHIFT: cannot sell without an open shift; close once; then open a new shift', async () => {
  await assertSucceeds(getDocs(collection(mgrA(), 'shops/shopa/shifts')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/shifts/sh_casA2')));
  const db = cas1();
  await assertFails(setDoc(D(db, 'shops/shopa/shifts/second-open'), { uid: 'casA1', by: 'CAS1', openingCash: 0, cashSales: 0, status: 'open', openedAt: serverTimestamp(), v: 2 }));
  await assertFails(saleBatch(db, 'noShift', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { shiftId: 'missing' }).commit());
  const close = writeBatch(db);
  close.update(D(db, 'shops/shopa/shifts/sh_casA1'), { status: 'closed', actualCash: 97, expectedCash: 100, closedAt: serverTimestamp() });
  close.update(D(db, 'shops/shopa/members/casA1'), { activeShiftId: null });
  await assertSucceeds(close.commit());
  await assertFails(saleBatch(db, 'closedShiftSale', 'casA1', 'CAS1', [{ ...P1, q: 1 }]).commit());
  const reopen = writeBatch(db);
  reopen.set(D(db, 'shops/shopa/shifts/sh2_casA1'), { uid: 'casA1', by: 'CAS1', openingCash: 25, cashSales: 0, status: 'open', openedAt: serverTimestamp(), v: 2 });
  reopen.update(D(db, 'shops/shopa/members/casA1'), { activeShiftId: 'sh2_casA1' });
  await assertSucceeds(reopen.commit());
  await assertSucceeds(saleBatch(db, 'afterReopen', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { shiftId: 'sh2_casA1' }).commit());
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
  const amount = o.amount ?? q * price, debt = o.debt ?? 0, cash = o.cash ?? (amount - debt);
  b.set(D(db, `shops/shopa/returns/${rid}`), { saleId, pid, line, q, amount, debtCredit: debt, cashRefund: cash, ...(o.shift ? { shiftId: o.shift } : {}),
    reason: 'تالف', by: 'MGRA', uid: 'mgrA', t: serverTimestamp(), ...(o.ret || {}) });
  if (o.credit && debt > 0) {   // credit-sale return: settlement entry + balance decrease, same batch
    if (!o.noLedger) b.set(D(db, `shops/shopa/ledger/r_${rid}`), { cid: o.credit, type: 'return', amount: o.ledgerAmt ?? debt, ref: rid, by: 'MGRA', uid: 'mgrA', t: serverTimestamp() });
    if (!o.noAccount) b.update(D(db, `shops/shopa/customerAccounts/${o.credit}`), { balance: increment(o.balDelta ?? -debt), lastEntry: `r_${rid}` });
  }
  if (o.shift && !o.noShiftUpdate) b.update(D(db, `shops/shopa/shifts/${o.shift}`), { cashRefunds: increment(o.shiftDelta ?? cash), lastRefund: o.shiftLast ?? rid });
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


// ============================ F. per-cashier permissions, customers, credit, payments ============================
const permsOf = async (uid) => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(D(c.firestore(), `shops/shopa/perms/${uid}`))).data(); }); return d; };
const balOf = async (cid) => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(D(c.firestore(), `shops/shopa/customerAccounts/${cid}`))).data(); }); return d.balance; };
const setPerms = (uid, o) => env.withSecurityRulesDisabled(async (c) => { await updateDoc(D(c.firestore(), `shops/shopa/perms/${uid}`), o); });
const casWith = (o) => setPerms('casA1', o);
// Manager flips ONE permission: audit doc (kind perm-change, from/to) + perms update, one atomic batch.
function permBatch(db, uid, key, from, to, o = {}) {
  const aid = o.aid ?? `pc_${uid}_${key}_${String(to)}`; const b = writeBatch(db);
  if (!o.noAudit) b.set(D(db, `shops/shopa/audit/${aid}`), auditDoc(o.kind ?? 'perm-change', o.target ?? uid,
    { detail: { perm: key, from: o.afrom ?? from, to: o.ato ?? to }, ...(o.audit || {}) }));
  b.update(D(db, `shops/shopa/perms/${uid}`), { [key]: to, ...(o.extra || {}), ...(o.noRef ? {} : { lastAudit: o.lastAudit ?? aid }) });
  return b;
}
function payBatch(db, uid, by, pid, cid, amount, o = {}) {
  const b = writeBatch(db);
  const mgr = uid.startsWith('mgr'), method = o.method ?? 'cash', sh = o.shiftId ?? (mgr ? null : `sh_${uid}`);
  if (!o.noPay) b.set(D(db, `shops/shopa/payments/${pid}`), { cid, amount, by, uid, t: serverTimestamp(), method, ...(sh ? { shiftId: sh } : {}), ...(o.pay || {}) });
  if (!mgr && method === 'cash' && !o.noShiftUpdate && sh) b.update(D(db, `shops/shopa/shifts/${sh}`), { cashIn: increment(o.shiftDelta ?? amount), lastIn: o.shiftLast ?? pid });
  if (!o.noLedger) b.set(D(db, `shops/shopa/ledger/p_${pid}`), { cid, type: 'payment', amount: o.ledgerAmt ?? amount, ref: pid, by, uid, t: serverTimestamp() });
  if (!o.noAccount) b.update(D(db, `shops/shopa/customerAccounts/${cid}`), { balance: increment(o.balDelta ?? -amount), lastEntry: `p_${pid}` });
  return b;
}
function newCustBatch(db, id, o = {}) {
  const b = writeBatch(db);
  b.set(D(db, `shops/shopa/customers/${id}`), { name: 'جديد', creditEnabled: false, closed: false, updatedAt: serverTimestamp(), createdAt: serverTimestamp(), ...(o.cust || {}) });
  if (!o.noAccount) b.set(D(db, `shops/shopa/customerAccounts/${id}`), { balance: 0, ...(o.acct || {}) });
  return b;
}
const custUpd = (db, id, f) => updateDoc(D(db, `shops/shopa/customers/${id}`), { ...f, updatedAt: serverTimestamp() });
const C1 = { pid: 'p1', n: 'رز', p: 10 };

test('PERMS: manager changes one cashier permission with an audit entry (cashier, permission, old, new, who, when)', async () => {
  await assertSucceeds(permBatch(mgrA(), 'casA1', 'credit', false, true).commit());
  eq((await permsOf('casA1')).credit, true, 'credit now on');
  const a = await new Promise(async (res) => { await env.withSecurityRulesDisabled(async (c) => res((await getDoc(D(c.firestore(), 'shops/shopa/audit/pc_casA1_credit_true'))).data())); });
  eq(a.kind, 'perm-change'); eq(a.target, 'casA1'); eq(a.detail.perm, 'credit'); eq(a.detail.from, false); eq(a.detail.to, true); eq(a.by, 'MGRA'); eq(a.uid, 'mgrA');
});
test('PERMS: IMMEDIATE EFFECT without re-login — the same cashier session is allowed, then blocked, on the very next request', async () => {
  const db = cas1();                                     // one long-lived session, never re-authenticated
  await assertFails(saleBatch(db, 'im1', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
  await assertSucceeds(permBatch(mgrA(), 'casA1', 'credit', false, true).commit());
  await assertSucceeds(saleBatch(db, 'im2', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
  await assertSucceeds(permBatch(mgrA(), 'casA1', 'credit', true, false, { aid: 'off' }).commit());
  await assertFails(saleBatch(db, 'im3', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
  eq(await qtyOf('p1'), 4, 'only the allowed sale deducted stock');
});
test('PERMS: a cashier can read ONLY their own permission doc; never list; never write (own or others)', async () => {
  await assertSucceeds(getDoc(D(cas1(), 'shops/shopa/perms/casA1')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/perms/casA2')));
  await assertFails(getDocs(collection(cas1(), 'shops/shopa/perms')));
  await assertSucceeds(getDocs(collection(mgrA(), 'shops/shopa/perms')));
  await assertFails(permBatch(cas1(), 'casA1', 'credit', false, true).commit());        // self-grant with a forged audit
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/perms/casA1'), { credit: true }));  // direct SDK write
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/perms/casA2'), { credit: true }));
  await assertFails(setDoc(D(cas1(), 'shops/shopa/perms/casA1'), { cash: true, credit: true, customersEdit: true, customersView: true, payments: true, profits: true, reports: true, closeAccount: true }));
  await assertFails(deleteDoc(D(cas1(), 'shops/shopa/perms/casA1')));
  eq((await permsOf('casA1')).credit, false, 'unchanged');
});
test('PERMS: change integrity — audit mandatory, truthful from/to, one permission per request, right target, never reused', async () => {
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/perms/casA1'), { credit: true, lastAudit: 'x' }));          // no audit doc
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { noAudit: true, lastAudit: 'ghost' }).commit());
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { noRef: true }).commit());               // audit but no reference
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { afrom: true }).commit());               // lying about the old value
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { ato: false }).commit());                 // lying about the new value
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { target: 'casA2' }).commit());           // audit about another cashier
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { kind: 'member-update' }).commit());      // wrong kind
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { audit: { uid: 'casA1' } }).commit());    // forged actor
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, true, { extra: { profits: true } }).commit());   // two permissions at once
  await assertFails(permBatch(mgrA(), 'casA1', 'cash', true, true).commit());                                    // no-op change
  await assertFails(permBatch(mgrA(), 'casA1', 'credit', false, 'yes').commit());                                // non-boolean
  await assertFails(permBatch(mgrA(), 'casA1', 'isAdmin', false, true).commit());                            // unknown permission
  await assertSucceeds(permBatch(mgrA(), 'casA1', 'credit', false, true, { aid: 'once' }).commit());
  await assertFails(permBatch(mgrA(), 'casA1', 'profits', false, true, { aid: 'once' }).commit());              // audit id already consumed
  eq((await permsOf('casA1')).profits, false, 'profits untouched');
});
test('PERMS: a manager of another shop, and the super admin, cannot change or read permissions', async () => {
  await assertFails(permBatch(mgrB(), 'casA1', 'credit', false, true).commit());
  await assertFails(getDoc(D(mgrB(), 'shops/shopa/perms/casA1')));
  await assertFails(getDoc(D(root(), 'shops/shopa/perms/casA1')));
  await assertFails(updateDoc(D(root(), 'shops/shopa/perms/casA1'), { credit: true }));
  await assertFails(getDoc(D(casB(), 'shops/shopa/perms/casA1')));
});
test('PERMS: changing ONE cashier never affects another cashier (all eight switches)', async () => {
  const keys = ['cash', 'credit', 'customersEdit', 'customersView', 'payments', 'profits', 'reports', 'closeAccount'];
  const before = await permsOf('casA2');
  for (const k of keys) {
    const cur = (await permsOf('casA1'))[k];
    await assertSucceeds(permBatch(mgrA(), 'casA1', k, cur, !cur, { aid: 'i_' + k }).commit());
  }
  const after = await permsOf('casA2');
  eq(JSON.stringify(after), JSON.stringify(before), 'cashier 2 untouched');
  // behaviour, not just data: cashier 1 now sells on credit, cashier 2 still cannot, and can still sell cash
  await assertSucceeds(saleBatch(cas1(), 'ind1', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
  await assertFails(saleBatch(cas2(), 'ind2', 'casA2', 'CAS2', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
  await assertSucceeds(saleBatch(cas2(), 'ind3', 'casA2', 'CAS2', [{ ...C1, q: 1 }]).commit());
});
test('PERMS: new cashier is created WITH a least-privilege permission doc (only cash); elevated defaults or missing doc are refused', async () => {
  await assertSucceeds(createMemberBatch(mgrA(), 'shopa', 'n1', 'ali').commit());
  eq((await permsOf('n1')).cash, true); eq((await permsOf('n1')).profits, false);
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n2', 'bo', {}, { noPerms: true }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n3', 'cy', {}, { perms: { profits: true } }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n4', 'dz', {}, { perms: { credit: true } }).commit());
  await assertFails(createMemberBatch(mgrA(), 'shopa', 'n5', 'ed', {}, { perms: { isAdmin: true } }).commit());
});
test('PERMS: a legacy cashier with NO permission doc is denied sales and all gated data (fail closed)', async () => {
  await env.withSecurityRulesDisabled(async (c) => { await deleteDoc(D(c.firestore(), 'shops/shopa/perms/casA1')); });
  await assertFails(saleBatch(cas1(), 'lg1', 'casA1', 'CAS1', [{ ...C1, q: 1 }]).commit());
  await assertFails(getDoc(D(cas1(), 'shops/shopa/customers/k1')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/saleCosts/s0')));
});

test('CASH SALE: needs the cash permission; revoking it blocks the sale in Firestore and leaves stock untouched', async () => {
  await assertSucceeds(saleBatch(cas1(), 'c1', 'casA1', 'CAS1', [{ ...C1, q: 1 }]).commit());
  await casWith({ cash: false });
  await assertFails(saleBatch(cas1(), 'c2', 'casA1', 'CAS1', [{ ...C1, q: 1 }]).commit());
  eq(await qtyOf('p1'), 4);
  await assertSucceeds(saleBatch(cas2(), 'c3', 'casA2', 'CAS2', [{ ...C1, q: 1 }]).commit());   // others unaffected
  await assertSucceeds(saleBatch(mgrA(), 'c4', 'mgrA', 'MGRA', [{ ...C1, q: 1 }]).commit());     // manager always can
});
test('CREDIT SALE: stock deducted immediately, sale marked credit, debt recorded on the customer, ledger entry written', async () => {
  await casWith({ credit: true });
  await assertSucceeds(saleBatch(cas1(), 'cr1', 'casA1', 'CAS1', [{ ...C1, q: 2 }, { ...P2, q: 3 }], { credit: 'k1' }).commit());
  eq(await qtyOf('p1'), 3, 'stock deducted now'); eq(await qtyOf('p2'), 17);
  eq(await balOf('k1'), 82, 'debt 50 + 32');
  eq(await exists('shops/shopa/ledger/c_cr1'), true); eq(await exists('shops/shopa/stockMoves/cr1_p1'), true);
});
test('CREDIT SALE needs the credit permission, independent of cash: credit-only cashier can sell on credit but not cash', async () => {
  await casWith({ credit: true, cash: false });
  await assertSucceeds(saleBatch(cas1(), 'co1', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
  await assertFails(saleBatch(cas1(), 'co2', 'casA1', 'CAS1', [{ ...C1, q: 1 }]).commit());
});
test('CREDIT SALE blocked in Firestore when the permission is off: no stock change, no debt, no ledger', async () => {
  await assertFails(saleBatch(cas1(), 'cx1', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
  eq(await qtyOf('p1'), 5); eq(await balOf('k1'), 50); eq(await exists('shops/shopa/ledger/c_cx1'), false); eq(await exists('shops/shopa/sales/cx1'), false);
});
test('CREDIT SALE: per-customer switch — credit disabled, closed or unknown customers are refused', async () => {
  await casWith({ credit: true });
  await assertFails(saleBatch(cas1(), 'cd1', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'kNo' }).commit());
  await assertFails(saleBatch(cas1(), 'cd2', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'kClosed' }).commit());
  await assertFails(saleBatch(cas1(), 'cd3', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'ghost' }).commit());
  await assertFails(saleBatch(cas1(), 'cd4', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'shopb' }).commit());
  eq(await qtyOf('p1'), 5);
  await assertSucceeds(updateDoc(D(mgrA(), 'shops/shopa/customers/k0'), { creditEnabled: false, updatedAt: serverTimestamp() }));
  await assertFails(saleBatch(cas1(), 'cd5', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'k0' }).commit());   // manager just switched it off
});
test('CREDIT SALE tampering: missing/forged ledger or balance, mismatched pay/cid, replay — all refused', async () => {
  await casWith({ credit: true });
  const L = [{ ...C1, q: 1 }];
  await assertFails(saleBatch(cas1(), 't1', 'casA1', 'CAS1', L, { credit: 'k1', noLedger: true }).commit());
  await assertFails(saleBatch(cas1(), 't2', 'casA1', 'CAS1', L, { credit: 'k1', noAccount: true }).commit());   // debt not recorded
  await assertFails(saleBatch(cas1(), 't3', 'casA1', 'CAS1', L, { credit: 'k1', balDelta: 1 }).commit());       // debt understated
  await assertFails(saleBatch(cas1(), 't4', 'casA1', 'CAS1', L, { credit: 'k1', ledgerAmt: 1 }).commit());      // ledger amount != total
  await assertFails(saleBatch(cas1(), 't5', 'casA1', 'CAS1', L, { sale: { cid: 'k1' } }).commit());           // cash sale carrying a customer id
  await assertFails(saleBatch(cas1(), 't6', 'casA1', 'CAS1', L, { credit: 'k1', sale: { pay: 'free' } }).commit());
  await assertFails(saleBatch(cas1(), 't7', 'casA1', 'CAS1', L, { credit: 'k1', sale: { cid: 'k0' } }).commit());  // ledger customer != sale customer
  await assertFails(saleBatch(cas1(), 't8', 'casA1', 'CAS1', L, { credit: 'k1', balDelta: -10 }).commit());     // debt lowered during a "sale"
  await assertSucceeds(saleBatch(cas1(), 't9', 'casA1', 'CAS1', L, { credit: 'k1' }).commit());
  await assertFails(saleBatch(cas1(), 't9', 'casA1', 'CAS1', L, { credit: 'k1' }).commit());                    // resend: refused, debt once
  eq(await balOf('k1'), 60); eq(await qtyOf('p1'), 4);
});
test('CREDIT SALE basket sizes 1..6 (reports the first failing size)', async () => {
  await casWith({ credit: true });
  await env.withSecurityRulesDisabled(async (c) => { const adm = c.firestore();
    for (let i = 0; i < 8; i++) await setDoc(D(adm, `shops/shopa/products/b${i}`), { name: `b${i}`, price: 2, qty: 10, active: true }); });
  const lines = (n) => Array.from({ length: n }, (_, i) => ({ pid: `b${i}`, n: `b${i}`, p: 2, q: 1 }));
  const report = [];
  for (let n = 1; n <= 6; n++) {
    try { await assertSucceeds(saleBatch(cas1(), 'ck' + n, 'casA1', 'CAS1', lines(n), { credit: 'k1' }).commit()); report.push(`${n}:ok`); }
    catch (e) { report.push(`${n}:FAIL(${String(e.message).replace(/\s+/g, ' ').slice(0, 200)})`); }
  }
  console.log('CREDIT BASKET REPORT ' + report.join(' | '));
  if (report.some(x => x.includes('FAIL'))) throw new Error('credit basket sizes: ' + report.join(' | '));
  await assertFails(saleBatch(cas1(), 'ck7', 'casA1', 'CAS1', lines(7), { credit: 'k1' }).commit());
});

test('PAYMENTS: partial then full payment; balance falls, immutable payment + ledger rows written; needs the payments permission', async () => {
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'pay0', 'k1', 20).commit());   // no permission
  await casWith({ payments: true });
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'pay1', 'k1', 20).commit());
  eq(await balOf('k1'), 30);
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'pay2', 'k1', 30).commit());
  eq(await balOf('k1'), 0);
  eq(await exists('shops/shopa/payments/pay2'), true); eq(await exists('shops/shopa/ledger/p_pay2'), true);
});
test('PAYMENTS: overpayment, zero/negative, forged balance/ledger, missing rows, replay and wrong customer are refused', async () => {
  await casWith({ payments: true });
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q1', 'k1', 51).commit());                    // overpay
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q2', 'k1', 0).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q3', 'k1', -5).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q4', 'k1', 10, { balDelta: -40 }).commit()); // balance cut more than paid
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q5', 'k1', 10, { balDelta: +10 }).commit()); // balance RAISED by a "payment"
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q6', 'k1', 10, { noLedger: true }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q7', 'k1', 10, { noAccount: true }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q8', 'k1', 10, { noPay: true }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'q9', 'k1', 10, { ledgerAmt: 5 }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'qa', 'k1', 10, { pay: { uid: 'casA2' } }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'qb', 'k1', 10, { pay: { by: 'MGRA' } }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'qc', 'k1', 10, { pay: { extra: 1 } }).commit());
  eq(await balOf('k1'), 50, 'nothing leaked through');
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'ok1', 'k1', 10).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'ok1', 'k1', 10).commit());                   // replay of same payment id
  eq(await balOf('k1'), 40);
});
test('PAYMENTS & LEDGER ARE IMMUTABLE: no update/delete by cashier, manager or super admin; account cannot be deleted', async () => {
  await casWith({ payments: true });
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'im', 'k1', 10).commit());
  for (const db of [cas1(), mgrA(), root()]) {
    await assertFails(updateDoc(D(db, 'shops/shopa/payments/im'), { amount: 1 }));
    await assertFails(deleteDoc(D(db, 'shops/shopa/payments/im')));
    await assertFails(updateDoc(D(db, 'shops/shopa/ledger/p_im'), { amount: 1 }));
    await assertFails(deleteDoc(D(db, 'shops/shopa/ledger/p_im')));
    await assertFails(deleteDoc(D(db, 'shops/shopa/ledger/seed')));
  }
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/customerAccounts/k1')));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/customers/k1')));
});
test('BALANCE CANNOT MOVE WITHOUT A LEDGER ENTRY: direct SDK writes by cashier or manager are refused', async () => {
  await casWith({ payments: true, credit: true, customersEdit: true });
  for (const db of [cas1(), mgrA()]) {
    await assertFails(updateDoc(D(db, 'shops/shopa/customerAccounts/k1'), { balance: 0 }));
    await assertFails(updateDoc(D(db, 'shops/shopa/customerAccounts/k1'), { balance: increment(-50), lastEntry: 'zzz' }));
    await assertFails(updateDoc(D(db, 'shops/shopa/customerAccounts/k1'), { balance: 999999 }));
    await assertFails(setDoc(D(db, 'shops/shopa/ledger/free'), { cid: 'k1', type: 'payment', amount: 50, ref: 'free', by: 'X', uid: db === mgrA() ? 'mgrA' : 'casA1', t: serverTimestamp() }));
  }
  eq(await balOf('k1'), 50);
});
test('A LEDGER "credit" ENTRY CANNOT BE FAKED WITHOUT A REAL CREDIT SALE (no debt can be invented or reassigned)', async () => {
  await casWith({ credit: true });
  const db = cas1(), b = writeBatch(db);
  b.set(D(db, 'shops/shopa/ledger/c_fake'), { cid: 'k0', type: 'credit', amount: 100, ref: 'fake', by: 'CAS1', uid: 'casA1', t: serverTimestamp() });
  b.update(D(db, 'shops/shopa/customerAccounts/k0'), { balance: increment(100), lastEntry: 'c_fake' });
  await assertFails(b.commit());
  eq(await balOf('k0'), 0);
});

test('CUSTOMERS: create/edit needs customersEdit; a cashier can never enable credit for a customer; manager can', async () => {
  await assertFails(newCustBatch(cas1(), 'n1').commit());
  await casWith({ customersEdit: true });
  await assertSucceeds(newCustBatch(cas1(), 'n1').commit());
  await assertFails(newCustBatch(cas1(), 'n2', { cust: { creditEnabled: true } }).commit());          // cashier cannot grant credit
  await assertFails(newCustBatch(cas1(), 'n3', { acct: { balance: 500 } }).commit());                 // opening debt invented
  await assertFails(newCustBatch(cas1(), 'n4', { noAccount: true }).commit());
  await assertFails(newCustBatch(cas1(), 'n1').commit());                                              // already exists as create
  await assertSucceeds(custUpd(cas1(), 'n1', { name: 'اسم جديد' }));
  await assertFails(custUpd(cas1(), 'n1', { creditEnabled: true }));
  await assertSucceeds(custUpd(mgrA(), 'n1', { creditEnabled: true }));
  await assertFails(custUpd(cas2(), 'n1', { name: 'x' }));                                             // cas2 has no customersEdit
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/customers/n1')));
});
test('CUSTOMERS: closing an account needs closeAccount AND zero balance; only the manager can reopen', async () => {
  await casWith({ closeAccount: true, customersEdit: true });
  await assertFails(custUpd(cas1(), 'k1', { closed: true }));          // owes 50
  await assertSucceeds(custUpd(cas1(), 'k0', { closed: true }));
  await assertFails(custUpd(cas1(), 'k0', { closed: false }));         // cannot reopen
  await assertFails(custUpd(cas2(), 'kNo', { closed: true }));         // cas2 lacks closeAccount
  await assertSucceeds(custUpd(mgrA(), 'k0', { closed: false }));
  await assertFails(saleBatch(cas1(), 'cl1', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { credit: 'kClosed' }).commit());
});
test('READ GATING: customers/balances/ledger/payments need the matching permission; costs/profit need profits; reports need reports', async () => {
  const can = (db, p) => assertSucceeds(getDoc(D(db, p))); const no = (db, p) => assertFails(getDoc(D(db, p)));
  await no(cas1(), 'shops/shopa/customers/k1'); await no(cas1(), 'shops/shopa/customerAccounts/k1');
  await no(cas1(), 'shops/shopa/ledger/seed'); await no(cas1(), 'shops/shopa/saleCosts/s0'); await no(cas1(), 'shops/shopa/costHistory/h_p1_0');
  await assertFails(getDocs(collection(cas1(), 'shops/shopa/sales')));       // own-sales query is allowed only with the where() filter
  await casWith({ customersView: true });
  await can(cas1(), 'shops/shopa/customers/k1'); await can(cas1(), 'shops/shopa/customerAccounts/k1'); await can(cas1(), 'shops/shopa/ledger/seed');
  await no(cas1(), 'shops/shopa/saleCosts/s0');                              // seeing debts is NOT seeing profit
  await casWith({ customersView: false, profits: true });
  await can(cas1(), 'shops/shopa/saleCosts/s0'); await can(cas1(), 'shops/shopa/costHistory/h_p1_0');
  await no(cas1(), 'shops/shopa/customerAccounts/k1');                        // and profit is NOT debts
  await no(cas2(), 'shops/shopa/saleCosts/s0');                               // other cashier still blind
  await casWith({ profits: false, reports: true });
  await assertSucceeds(getDocs(collection(cas1(), 'shops/shopa/sales')));    // all shop sales for reports
  await assertFails(getDocs(collection(cas2(), 'shops/shopa/sales')));
  await no(cas1(), 'shops/shopa/saleCosts/s0');                               // reports without profits: still no cost
});
test('CROSS-SHOP ISOLATION for the new collections: no read, no write, no credit sale, no payment, no permission change', async () => {
  for (const db of [casB(), mgrB(), root()]) {
    await assertFails(getDoc(D(db, 'shops/shopa/customers/k1')));
    await assertFails(getDoc(D(db, 'shops/shopa/customerAccounts/k1')));
    await assertFails(getDocs(collection(db, 'shops/shopa/ledger')));
    await assertFails(getDocs(collection(db, 'shops/shopa/payments')));
  }
  await assertFails(updateDoc(D(mgrB(), 'shops/shopa/customerAccounts/k1'), { balance: 0 }));
  await assertFails(newCustBatch(mgrB(), 'x1').commit());
  await assertFails(payBatch(mgrB(), 'mgrB', 'MGRB', 'xp', 'k1', 10).commit());
  await assertFails(custUpd(mgrB(), 'k1', { creditEnabled: false }));
});
test('UNAUTHENTICATED / STRANGER direct access to the new collections is refused', async () => {
  for (const db of [anon(), eve()]) {
    await assertFails(getDoc(D(db, 'shops/shopa/customers/k1')));
    await assertFails(getDoc(D(db, 'shops/shopa/perms/casA1')));
    await assertFails(setDoc(D(db, 'shops/shopa/payments/z'), { cid: 'k1', amount: 1, by: 'x', uid: 'eve', t: serverTimestamp() }));
  }
});
test('DEACTIVATED cashier keeps no customer/credit/payment access even if the permission doc says yes', async () => {
  await setPerms('casOff', { credit: true, payments: true, customersView: true });
  await assertFails(getDoc(D(casOff(), 'shops/shopa/customers/k1')));
  await assertFails(saleBatch(casOff(), 'of1', 'casOff', 'OFF', [{ ...C1, q: 1 }], { credit: 'k1' }).commit());
});


// ============================ G. shifts: server-kept cash counter, start / history / close ============================
const SH = 'shops/shopa/shifts/sh_casA1';
const shiftOf = async (id = 'sh_casA1') => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(D(c.firestore(), `shops/shopa/shifts/${id}`))).data(); }); return d; };
const memberShift = async (uid) => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(D(c.firestore(), `shops/shopa/members/${uid}`))).data().activeShiftId ?? null; }); return d; };
function closeShiftBatch(db, uid, id, f, o = {}) {
  const b = writeBatch(db);
  b.update(D(db, `shops/shopa/shifts/${id}`), { status: 'closed', actualCash: 95, expectedCash: 100, closedAt: serverTimestamp(), ...f });
  if (!o.keepPointer) b.update(D(db, `shops/shopa/members/${uid}`), { activeShiftId: null });
  return b;
}
function startShiftBatch(db, uid, id, f = {}, o = {}) {
  const b = writeBatch(db);
  const doc0 = { uid, by: uid === 'casA1' ? 'CAS1' : 'X', openingCash: 10, cashSales: 0, status: 'open', openedAt: serverTimestamp(), v: 2, ...f };
  if (o.noV) delete doc0.v;
  b.set(D(db, `shops/shopa/shifts/${id}`), doc0);
  if (!o.noPointer) b.update(D(db, `shops/shopa/members/${uid}`), { activeShiftId: o.pointer ?? id });
  return b;
}
async function closedCashier(uid, db) {   // helper: close the seeded shift so a new one can be started
  await assertSucceeds(closeShiftBatch(db, uid, `sh_${uid}`, {}).commit());
}

test('SHIFT START: needs v2 shape, zero counter, non-negative opening cash, own pointer; one open shift at a time', async () => {
  const db = cas1(); await closedCashier('casA1', db);
  await assertFails(startShiftBatch(db, 'casA1', 'n1', {}, { noV: true }).commit());                 // missing version
  await assertFails(startShiftBatch(db, 'casA1', 'n2', { v: 1 }).commit());
  await assertFails(startShiftBatch(db, 'casA1', 'n3', { cashSales: 50 }).commit());               // pre-loaded counter
  await assertFails(startShiftBatch(db, 'casA1', 'n4', { openingCash: -1 }).commit());
  await assertFails(startShiftBatch(db, 'casA1', 'n5', { uid: 'casA2' }).commit());                // for somebody else
  await assertFails(startShiftBatch(db, 'casA1', 'n6', { by: 'MGR' }).commit());                   // forged name
  await assertFails(startShiftBatch(db, 'casA1', 'n7', { status: 'closed' }).commit());
  await assertFails(startShiftBatch(db, 'casA1', 'n8', {}, { noPointer: true }).commit());         // shift without pointer
  await assertFails(startShiftBatch(db, 'casA1', 'n9', {}, { pointer: 'other' }).commit());        // pointer to a different shift
  await assertFails(startShiftBatch(db, 'casA1', 'nA', { lastSale: 'x' }).commit());               // extra key
  await assertFails(startShiftBatch(mgrA(), 'mgrA', 'nB').commit());                               // managers do not run shifts
  await assertSucceeds(startShiftBatch(db, 'casA1', 'ok1', { openingCash: 40 }).commit());
  eq(await memberShift('casA1'), 'ok1');
  await assertFails(startShiftBatch(db, 'casA1', 'ok2').commit());                                  // already has an open shift
  eq(await memberShift('casA1'), 'ok1');
});
test('SHIFT START: a cashier cannot move another cashier pointer or start a shift in another shop', async () => {
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/members/casA2'), { activeShiftId: null }));
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/members/casA1'), { activeShiftId: 'sh_casA2' }));
  await assertFails(updateDoc(D(casB(), 'shops/shopa/members/casA1'), { activeShiftId: null }));
  await assertFails(setDoc(D(casB(), 'shops/shopa/shifts/zz'), { uid: 'casB', by: 'CASB', openingCash: 0, cashSales: 0, status: 'open', openedAt: serverTimestamp(), v: 2 }));
});
test('SHIFT COUNTER: every cash sale moves it by exactly its total; credit sales do not', async () => {
  await assertSucceeds(saleBatch(cas1(), 'a1', 'casA1', 'CAS1', [{ ...P1, q: 2 }]).commit());                       // 20
  await assertSucceeds(saleBatch(cas1(), 'a2', 'casA1', 'CAS1', [{ ...P2, q: 3 }]).commit());                       // 12
  eq((await shiftOf()).cashSales, 32, 'two cash sales'); eq((await shiftOf()).lastSale, 'a2');
  await casWith({ credit: true });
  await assertSucceeds(saleBatch(cas1(), 'a3', 'casA1', 'CAS1', [{ ...P1, q: 1 }], { credit: 'k1' }).commit());     // credit: counter untouched
  eq((await shiftOf()).cashSales, 32, 'credit sale does not enter the cash counter');
});
test('SHIFT COUNTER TAMPERING: skipped, understated, inflated, replayed, foreign or standalone updates are refused', async () => {
  const L = [{ ...P1, q: 1 }];
  await assertFails(saleBatch(cas1(), 'b1', 'casA1', 'CAS1', L, { noShiftUpdate: true }).commit());                 // cash sale hidden from the drawer total
  await assertFails(saleBatch(cas1(), 'b2', 'casA1', 'CAS1', L, { shiftDelta: 1 }).commit());                       // understated
  await assertFails(saleBatch(cas1(), 'b3', 'casA1', 'CAS1', L, { shiftDelta: 500 }).commit());                     // inflated
  await assertFails(saleBatch(cas1(), 'b4', 'casA1', 'CAS1', L, { shiftLast: 'someone-else' }).commit());           // marker not this sale
  await assertFails(updateDoc(D(cas1(), SH), { cashSales: 0 }));                                                      // direct
  await assertFails(updateDoc(D(cas1(), SH), { cashSales: increment(-5), lastSale: 'zz' }));
  await assertFails(updateDoc(D(cas1(), SH), { cashSales: 999, lastSale: 'sP' }));                                    // marker of a pre-existing sale
  await assertFails(updateDoc(D(mgrA(), SH), { cashSales: 0 }));
  await assertFails(updateDoc(D(cas2(), SH), { cashSales: 5, lastSale: 'x' }));                                        // another cashier
  eq((await shiftOf()).cashSales, 0, 'counter untouched by every attempt'); eq(await qtyOf('p1'), 5);
  await assertSucceeds(saleBatch(cas1(), 'b5', 'casA1', 'CAS1', L).commit());
  await assertFails(saleBatch(cas1(), 'b5', 'casA1', 'CAS1', L).commit());                                            // replay of the same sale id
  eq((await shiftOf()).cashSales, 10);
  const db = cas1(), b = writeBatch(db);                                                                               // a second accrual in the same batch as a sale
  b.update(D(db, SH), { cashSales: increment(10), lastSale: 'b5' }); await assertFails(b.commit());
});
test('SHIFT CLOSE: expected cash comes from the server counter; a client-supplied total, wrong expected, or negative cash is refused', async () => {
  const db = cas1();
  await assertSucceeds(saleBatch(db, 'c1', 'casA1', 'CAS1', [{ ...P1, q: 2 }]).commit());                              // counter 20, expected 120
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 100 }).commit());                         // ignores the counter
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { cashSales: 0, expectedCash: 100 }).commit());           // rewrites the counter to hide sales
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { cashSales: 30, expectedCash: 130 }).commit());          // v2: counter is not a client field (even with a consistent expected)
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120, actualCash: -1 }).commit());
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120, actualCash: 'a' }).commit());
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120, status: 'open' }).commit());
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120, openingCash: 0 }).commit());         // rewrites history
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120 }, { keepPointer: true }).commit()); // closed shift still pointed at
  await assertFails(closeShiftBatch(mgrA(), 'mgrA', 'sh_casA1', { expectedCash: 120 }, { keepPointer: true }).commit());
  await assertFails(closeShiftBatch(cas2(), 'casA2', 'sh_casA1', { expectedCash: 120 }, { keepPointer: true }).commit());
  eq((await shiftOf()).status, 'open');
  await assertSucceeds(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120, actualCash: 118 }).commit());
  const s = await shiftOf(); eq(s.status, 'closed'); eq(s.expectedCash, 120); eq(s.actualCash, 118); eq(s.cashSales, 20); eq(s.openingCash, 100);
  eq(await memberShift('casA1'), null);
});
test('SHIFT CLOSE: closed shift is final (no second close, no accrual, no sale on it)', async () => {
  const db = cas1();
  await assertSucceeds(closeShiftBatch(db, 'casA1', 'sh_casA1', {}).commit());
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { actualCash: 1 }, { keepPointer: true }).commit());
  await assertFails(updateDoc(D(db, SH), { cashSales: 5, lastSale: 'q' }));
  await assertFails(saleBatch(db, 'd1', 'casA1', 'CAS1', [{ ...P1, q: 1 }]).commit());
  await assertFails(deleteDoc(D(db, SH))); await assertFails(deleteDoc(D(mgrA(), SH)));
});
test('SHIFT HISTORY: manager reads all shifts of the shop; a cashier only their own (queries); nobody from another shop', async () => {
  await assertSucceeds(getDocs(collection(mgrA(), 'shops/shopa/shifts')));
  await assertSucceeds(getDocs(query(collection(cas1(), 'shops/shopa/shifts'), where('uid', '==', 'casA1'))));
  await assertFails(getDocs(collection(cas1(), 'shops/shopa/shifts')));                                              // unfiltered list
  await assertFails(getDocs(query(collection(cas1(), 'shops/shopa/shifts'), where('uid', '==', 'casA2'))));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/shifts/sh_casA2')));
  for (const db of [casB(), mgrB(), root()]) await assertFails(getDocs(collection(db, 'shops/shopa/shifts')));
  await assertFails(getDoc(D(casOff(), 'shops/shopa/shifts/sh_casOff')));                                             // deactivated cashier
});
test('SHIFT per cashier: closing or selling in one cashier shift never touches another cashier shift', async () => {
  await assertSucceeds(saleBatch(cas2(), 'e1', 'casA2', 'CAS2', [{ ...P1, q: 1 }]).commit());
  await assertSucceeds(closeShiftBatch(cas1(), 'casA1', 'sh_casA1', {}).commit());
  const s2 = await shiftOf('sh_casA2'); eq(s2.status, 'open'); eq(s2.cashSales, 10); eq(await memberShift('casA2'), 'sh_casA2');
  await assertSucceeds(saleBatch(cas2(), 'e2', 'casA2', 'CAS2', [{ ...P1, q: 1 }]).commit());
});
test('LEGACY SHIFT (opened before v2, no counter): can still be closed once with the old rule, cannot make cash sales, can start a v2 shift after', async () => {
  const db = casLeg();
  await assertFails(saleBatch(db, 'l1', 'casLeg', 'LEG', [{ ...P1, q: 1 }]).commit());                                // cash sale needs the v2 counter
  const b = writeBatch(db);
  b.update(D(db, 'shops/shopa/shifts/sh_casLeg'), { status: 'closed', cashSales: 7, actualCash: 107, expectedCash: 107, closedAt: serverTimestamp() });
  b.update(D(db, 'shops/shopa/members/casLeg'), { activeShiftId: null });
  await assertSucceeds(b.commit());
  const s = await shiftOf('sh_casLeg'); eq(s.status, 'closed'); eq(s.cashSales, 7);
  await assertSucceeds(startShiftBatch(db, 'casLeg', 'nl1', { by: 'LEG' }).commit());
  await assertSucceeds(saleBatch(db, 'l2', 'casLeg', 'LEG', [{ ...P1, q: 1 }], { shiftId: 'nl1' }).commit());
});
test('CASH SALE 1..6 LINES with the shift counter (reports the first failing size)', async () => {
  await env.withSecurityRulesDisabled(async (c) => { const adm = c.firestore();
    for (let i = 0; i < 8; i++) await setDoc(D(adm, `shops/shopa/products/m${i}`), { name: `m${i}`, price: 2, qty: 10, active: true }); });
  const lines = (n) => Array.from({ length: n }, (_, i) => ({ pid: `m${i}`, n: `m${i}`, p: 2, q: 1 }));
  const report = [];
  for (let n = 1; n <= 6; n++) {
    try { await assertSucceeds(saleBatch(cas1(), 'm' + n, 'casA1', 'CAS1', lines(n)).commit()); report.push(`${n}:ok`); }
    catch (e) { report.push(`${n}:FAIL(${String(e.message).replace(/\s+/g, ' ').slice(0, 220)})`); }
  }
  console.log('SHIFT CASH BASKET REPORT ' + report.join(' | '));
  if (report.some(x => x.includes('FAIL'))) throw new Error('cash basket sizes: ' + report.join(' | '));
  eq((await shiftOf()).cashSales, 2 * (1 + 2 + 3 + 4 + 5 + 6), 'counter after six sales');
});


// ============================ H. P0: credit-return settlement, shift collections & refunds, manager force-close ============================
const shiftCash = async (id = 'sh_casA1') => { const s = await shiftOf(id); return (s.openingCash || 0) + (s.cashSales || 0) + (s.cashIn || 0) - (s.cashRefunds || 0); };
const balNow = (c) => balOf(c);
const P1L = { ...C1, q: 2 };   // 2 x 10 = 20
async function creditSale(id = 'cs1') {
  await casWith({ credit: true });
  await assertSucceeds(saleBatch(cas1(), id, 'casA1', 'CAS1', [P1L], { credit: 'k1' }).commit());   // k1: 50 -> 70, p1 5 -> 3
}
const RC = (rid, o = {}) => returnBatch(mgrA(), rid, { saleId: 'cs1', pid: 'p1', line: 0, q: 1, price: 10, ...o });
function forceCloseBatch(db, uid, id, o = {}) {
  const b = writeBatch(db), aid = o.aid ?? `fc_${id}`;
  if (!o.noAudit) b.set(D(db, `shops/shopa/audit/${aid}`), { kind: o.kind ?? 'shift-force-close', target: o.target ?? uid, detail: { shift: o.auditShift ?? id }, by: 'MGRA', uid: o.auditUid ?? 'mgrA', t: serverTimestamp() });
  b.update(D(db, `shops/shopa/shifts/${id}`), { status: 'closed', forced: true, closedBy: 'mgrA', actualCash: 90, expectedCash: o.expected ?? 100, closedAt: serverTimestamp(), ...(o.f || {}) });
  if (!o.noPointer) b.update(D(db, `shops/shopa/members/${uid}`), { activeShiftId: null, ...(o.noRef ? {} : { lastAudit: o.lastAudit ?? aid }) });
  return b;
}

test('CREDIT RETURN: returning goods sold on credit reduces the customer debt with a settlement ledger entry (stock back, once)', async () => {
  await creditSale();
  eq(await balNow('k1'), 70);
  await assertSucceeds(RC('rc1', { credit: 'k1', debt: 10, cash: 0 }).commit());
  eq(await balNow('k1'), 60, 'debt 70 -> 60'); eq(await qtyOf('p1'), 4, 'stock back');
  eq(await exists('shops/shopa/ledger/r_rc1'), true);
  await assertSucceeds(RC('rc2', { credit: 'k1', debt: 10, cash: 0, prev: 1 }).commit());          // second unit (cumulative cap 2)
  eq(await balNow('k1'), 50);
  await assertFails(RC('rc3', { credit: 'k1', debt: 10, cash: 0, prev: 2 }).commit());              // third unit: sold only 2
  eq(await balNow('k1'), 50);
});
test('CREDIT RETURN tampering: wrong split, missing/forged ledger or balance, replay, cashier, other shop — all refused', async () => {
  await creditSale();
  const k = { credit: 'k1', debt: 10, cash: 0 };
  await assertFails(RC('t1', { credit: 'k1', debt: 0, cash: 10 }).commit());                      // pocket the money instead of cutting the debt
  await assertFails(RC('t2', { credit: 'k1', debt: 5, cash: 5 }).commit());                        // partial split although the debt can absorb all
  await assertFails(RC('t3', { ...k, noLedger: true }).commit());
  await assertFails(RC('t4', { ...k, noAccount: true }).commit());
  await assertFails(RC('t5', { ...k, ledgerAmt: 4 }).commit());
  await assertFails(RC('t6', { ...k, balDelta: -3 }).commit());                                    // debt cut by another amount
  await assertFails(RC('t7', { ...k, balDelta: 10 }).commit());                                    // debt RAISED by a return
  await assertFails(RC('t8', { ...k, credit: 'k0' }).commit());                                    // another customer's account
  await assertFails(RC('t9', { debt: 10, cash: 0 }).commit());                                     // no ledger/account at all
  eq(await balNow('k1'), 70, 'untouched'); eq(await qtyOf('p1'), 3);
  // a "return" ledger entry cannot be created without a real return, nor by a cashier
  await casWith({ payments: true, credit: true });
  const db = cas1(), b = writeBatch(db);
  b.set(D(db, 'shops/shopa/ledger/r_zz'), { cid: 'k1', type: 'return', amount: 70, ref: 'zz', by: 'CAS1', uid: 'casA1', t: serverTimestamp() });
  b.update(D(db, 'shops/shopa/customerAccounts/k1'), { balance: increment(-70), lastEntry: 'r_zz' });
  await assertFails(b.commit());
  const m = mgrA(), b2 = writeBatch(m);
  b2.set(D(m, 'shops/shopa/ledger/r_yy'), { cid: 'k1', type: 'return', amount: 70, ref: 'yy', by: 'MGRA', uid: 'mgrA', t: serverTimestamp() });
  b2.update(D(m, 'shops/shopa/customerAccounts/k1'), { balance: increment(-70), lastEntry: 'r_yy' });
  await assertFails(b2.commit());                                                                  // manager cannot wipe a debt without a return
  eq(await balNow('k1'), 70);
  await assertSucceeds(RC('ok', k).commit());
  await assertFails(RC('ok', k).commit());                                                          // replay of the same return id
  await assertFails(returnBatch(mgrB(), 'xs', { saleId: 'cs1', pid: 'p1', line: 0, q: 1, price: 10, ...k }).commit());
  eq(await balNow('k1'), 60);
});
test('CREDIT RETURN when the customer already paid: debt falls only to zero, the rest is a cash refund (never negative)', async () => {
  await creditSale();
  await setBalance('k1', 4);                                                                       // customer owes only 4 of this 20
  await assertFails(RC('p1', { credit: 'k1', debt: 10, cash: 0 }).commit());                       // would push the balance below zero
  await assertFails(RC('p2', { credit: 'k1', debt: 0, cash: 10 }).commit());                       // must use the debt first
  await assertSucceeds(RC('p3', { credit: 'k1', debt: 4, cash: 6 }).commit());
  eq(await balNow('k1'), 0, 'debt cleared, never negative');
  await assertSucceeds(RC('p4', { credit: 'k1', debt: 0, cash: 10, prev: 1 }).commit());           // nothing left to cut: full cash refund
  eq(await balNow('k1'), 0);
});
const setBalance = (c, v) => env.withSecurityRulesDisabled(async (x) => { await updateDoc(D(x.firestore(), `shops/shopa/customerAccounts/${c}`), { balance: v }); });

test('CASH RETURN + SHIFT: refund paid from an open shift is deducted from its expected cash; old formula no longer closes', async () => {
  await assertSucceeds(saleBatch(cas1(), 'cr', 'casA1', 'CAS1', [P1L]).commit());                    // drawer: 100 + 20
  eq(await shiftCash(), 120);
  await assertSucceeds(returnBatch(mgrA(), 'f1', { saleId: 'cr', pid: 'p1', line: 0, q: 1, price: 10, shift: 'sh_casA1' }).commit());
  const s = await shiftOf(); eq(s.cashRefunds, 10); eq(s.lastRefund, 'f1'); eq(await shiftCash(), 110);
  const db = cas1();
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120 }).commit());      // ignores the refund
  await assertSucceeds(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 110, actualCash: 110 }).commit());
});
test('CASH RETURN guards: forged counters, closed/legacy/foreign shifts, over-refund beyond the drawer, cashier tampering', async () => {
  await assertSucceeds(saleBatch(cas1(), 'cg', 'casA1', 'CAS1', [P1L]).commit());
  const R = (rid, o = {}) => returnBatch(mgrA(), rid, { saleId: 'cg', pid: 'p1', line: 0, q: 1, price: 10, ...o });
  await assertFails(R('g1', { shift: 'sh_casA1', shiftDelta: 1 }).commit());                          // understated
  await assertFails(R('g2', { shift: 'sh_casA1', shiftDelta: 50 }).commit());                         // inflated
  await assertFails(R('g3', { shift: 'sh_casA1', noShiftUpdate: true }).commit());                    // shiftId without counter move
  await assertFails(R('g4', { shift: 'sh_casA1', shiftLast: 'other' }).commit());
  await assertFails(R('g5', { shift: 'sh_casLeg' }).commit());                                        // legacy shift has no counters
  await assertFails(R('g6', { shift: 'sh_casA2', ret: { shiftId: 'sh_casA1' } }).commit());           // marker on one shift, id of another
  await assertFails(R('g7', { shift: 'sh_casA1', debt: 0, cash: 0, amount: 10, ret: { cashRefund: 0 } }).commit());   // shiftId with no cash
  await assertFails(updateDoc(D(mgrA(), SH), { cashRefunds: 5, lastRefund: 'zz' }));                  // standalone shift edit
  await assertFails(updateDoc(D(cas1(), SH), { cashRefunds: -50, lastRefund: 'zz' }));                // cashier inflating the drawer
  await env.withSecurityRulesDisabled(async (c) => { await updateDoc(D(c.firestore(), SH), { openingCash: 0, cashSales: 5 }); });   // drawer holds only 5
  await assertFails(R('g8', { shift: 'sh_casA1' }).commit());                                         // refund 10 > 5 in the drawer
  eq((await shiftOf()).cashRefunds ?? 0, 0);
  await assertSucceeds(R('g9').commit());                                                              // paid outside the drawer: no shift involved
  await assertSucceeds(closeShiftBatch(cas1(), 'casA1', 'sh_casA1', { expectedCash: 5 }).commit());
  await assertFails(returnBatch(mgrA(), 'g10', { saleId: 'cg', pid: 'p1', line: 0, q: 1, prev: 1, price: 10, shift: 'sh_casA1' }).commit());   // closed shift
});
test('CASH SALE RETURN: cumulative cap and amount still hold with the new fields', async () => {
  await assertFails(returnBatch(mgrA(), 'h1', { q: 2, price: 10 }).commit());                          // s0 sold 1
  await assertFails(returnBatch(mgrA(), 'h2', { ret: { debtCredit: 5, cashRefund: 5 } }).commit());   // cash sale cannot carry a debt credit
  await assertFails(returnBatch(mgrA(), 'h3', { ret: { cashRefund: 9 } }).commit());                  // split must add up to the amount
  await assertSucceeds(returnBatch(mgrA(), 'h4').commit());
});

test('DEBT COLLECTION IN A SHIFT: cash collected by a cashier enters the shift expected cash; other methods do not', async () => {
  await casWith({ payments: true });
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'c1', 'k1', 20).commit());                  // cash 20
  eq((await shiftOf()).cashIn, 20); eq(await balOf('k1'), 30); eq(await shiftCash(), 120);
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'c2', 'k1', 10, { method: 'other' }).commit());   // bank transfer: not in the drawer
  eq((await shiftOf()).cashIn, 20); eq(await balOf('k1'), 20); eq(await shiftCash(), 120);
  const db = cas1();
  await assertFails(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 100 }).commit());      // ignores the collection
  await assertSucceeds(closeShiftBatch(db, 'casA1', 'sh_casA1', { expectedCash: 120, actualCash: 120 }).commit());
});
test('DEBT COLLECTION guards: needs an open shift, counter must match, no skipping/inflating/replay, legacy shift refused, manager has no shift', async () => {
  await casWith({ payments: true });
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'd1', 'k1', 10, { noShiftUpdate: true }).commit());            // cash hidden from the drawer
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'd2', 'k1', 10, { shiftDelta: 1 }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'd3', 'k1', 10, { shiftDelta: 99 }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'd4', 'k1', 10, { shiftLast: 'x' }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'd5', 'k1', 10, { shiftId: 'sh_casA2' }).commit());             // someone else's shift
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'd6', 'k1', 10, { pay: { method: 'barter' } }).commit());
  await assertFails(updateDoc(D(cas1(), SH), { cashIn: 500, lastIn: 'nope' }));
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'ok', 'k1', 10).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'ok', 'k1', 10).commit());                                     // replay
  eq((await shiftOf()).cashIn, 10);
  await setPerms('casLeg', { payments: true });
  await assertFails(payBatch(casLeg(), 'casLeg', 'LEG', 'dl', 'k1', 10).commit());                                    // legacy shift: no counter
  await assertSucceeds(payBatch(mgrA(), 'mgrA', 'MGRA', 'dm', 'k1', 10).commit());                                     // manager keeps the cash himself
  await assertFails(payBatch(mgrA(), 'mgrA', 'MGRA', 'dm2', 'k1', 10, { shiftId: 'sh_casA1' }).commit());
  await assertSucceeds(closeShiftBatch(cas1(), 'casA1', 'sh_casA1', { expectedCash: 110 }).commit());
  await assertFails(payBatch(cas1(), 'casA1', 'CAS1', 'late', 'k1', 10).commit());                                     // no open shift any more
});

test('MANAGER FORCE-CLOSE: closes an absent cashier shift with audit; pointer cleared; the cashier is blocked, then can start a new shift', async () => {
  await assertSucceeds(saleBatch(cas1(), 'fs1', 'casA1', 'CAS1', [P1L]).commit());                   // 100 + 20 = 120
  await assertSucceeds(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { expected: 120, f: { actualCash: 118 } }).commit());
  const s = await shiftOf(); eq(s.status, 'closed'); eq(s.forced, true); eq(s.closedBy, 'mgrA'); eq(s.expectedCash, 120); eq(s.actualCash, 118);
  eq(await memberShift('casA1'), null);
  const a = await new Promise(async (res) => { await env.withSecurityRulesDisabled(async (c) => res((await getDoc(D(c.firestore(), 'shops/shopa/audit/fc_sh_casA1'))).data())); });
  eq(a.kind, 'shift-force-close'); eq(a.target, 'casA1'); eq(a.detail.shift, 'sh_casA1'); eq(a.by, 'MGRA');
  await assertFails(saleBatch(cas1(), 'fs2', 'casA1', 'CAS1', [{ ...C1, q: 1 }]).commit());          // stale session: no open shift
  await assertSucceeds(startShiftBatch(cas1(), 'casA1', 'fresh', { openingCash: 30 }).commit());
  await assertSucceeds(saleBatch(cas1(), 'fs3', 'casA1', 'CAS1', [{ ...C1, q: 1 }], { shiftId: 'fresh' }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { aid: 'again', expected: 120 }).commit());   // already closed: final
});
test('MANAGER FORCE-CLOSE counts collections and refunds in the expected cash', async () => {
  await casWith({ payments: true });
  await assertSucceeds(saleBatch(cas1(), 'fe1', 'casA1', 'CAS1', [P1L]).commit());                   // +20
  await assertSucceeds(payBatch(cas1(), 'casA1', 'CAS1', 'fe2', 'k1', 15).commit());                 // +15
  await assertSucceeds(returnBatch(mgrA(), 'fe3', { saleId: 'fe1', pid: 'p1', line: 0, q: 1, price: 10, shift: 'sh_casA1' }).commit());   // -10
  eq(await shiftCash(), 125);
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { expected: 120 }).commit());
  await assertSucceeds(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { expected: 125 }).commit());
});
test('MANAGER FORCE-CLOSE guards: audit mandatory and truthful, only the manager of the shop, no cashier forging, pointer must clear, only the right fields', async () => {
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { noAudit: true, noRef: true }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { noRef: true }).commit());                         // audit but no reference
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { kind: 'member-update' }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { target: 'casA2' }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { auditShift: 'sh_casA2' }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { auditUid: 'casA1' }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { noPointer: true }).commit());                     // shift closed but cashier still pointing at it
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { expected: 999 }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { f: { actualCash: -1 } }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { f: { closedBy: 'casA1' } }).commit());
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { f: { forced: false } }).commit());               // not marked as forced
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { f: { openingCash: 1 } }).commit());             // rewriting history
  await assertFails(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { f: { cashSales: 7 } }).commit());               // v2: counter not editable
  await assertFails(forceCloseBatch(mgrB(), 'casA1', 'sh_casA1').commit());                                         // other shop manager
  await assertFails(forceCloseBatch(cas2(), 'casA1', 'sh_casA1').commit());                                         // a cashier
  await assertFails(forceCloseBatch(cas1(), 'casA1', 'sh_casA1').commit());                                         // the cashier himself cannot mark it forced
  await assertFails(forceCloseBatch(root(), 'casA1', 'sh_casA1').commit());                                         // super admin is not a shop manager
  eq((await shiftOf()).status, 'open'); eq(await memberShift('casA1'), 'sh_casA1');
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/members/casA1'), { activeShiftId: null, lastAudit: 'zzz' }));  // pointer cleared with no closed shift
  await assertSucceeds(forceCloseBatch(mgrA(), 'casA1', 'sh_casA1', { aid: 'good' }).commit());
  eq((await shiftOf('sh_casA2')).status, 'open', 'other cashier shift untouched');
});
test('MANAGER FORCE-CLOSE of a LEGACY shift (no counters): allowed, with the manager-supplied cash sales total', async () => {
  await assertSucceeds(forceCloseBatch(mgrA(), 'casLeg', 'sh_casLeg', { expected: 107, f: { cashSales: 7, actualCash: 107 } }).commit());
  const s = await shiftOf('sh_casLeg'); eq(s.status, 'closed'); eq(s.forced, true); eq(s.cashSales, 7);
  eq(await memberShift('casLeg'), null);
});


// ============================ I. P1: paged / date-filtered queries and the restore write shapes ============================
const Q = (db, path, ...c) => getDocs(query(collection(db, path), ...c));
const D1 = Timestamp.fromMillis(Date.now() - 86400e3), D2 = Timestamp.fromMillis(Date.now() + 86400e3);
async function seedPaging() {
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore(); const T = (n) => Timestamp.fromMillis(Date.now() - n * 1000);
    for (let i = 0; i < 4; i++) {
      await setDoc(D(db, `shops/shopa/shifts/pg${i}`), { uid: i % 2 ? 'casA2' : 'casA1', by: 'X', openingCash: 1, cashSales: 0, status: 'closed', openedAt: T(i), v: 2 });
      await setDoc(D(db, `shops/shopa/sales/pg${i}`), { items: [{ pid: 'p1', n: 'x', q: 1, p: 1 }], total: 1, pay: 'cash', by: 'X', uid: i % 2 ? 'casA2' : 'casA1', t: T(i), shiftId: 'old' });
      await setDoc(D(db, `shops/shopa/ledger/pg${i}`), { cid: 'k1', type: 'credit', amount: 1, ref: 'x', by: 'X', uid: 'casA1', t: T(i) });
    }
  });
}
test('PAGED QUERIES (P1): manager pages shifts/sales/ledger with date range + cursor; results stay inside the shop', async () => {
  await seedPaging(); const m = mgrA();
  const a = await assertSucceeds(Q(m, 'shops/shopa/shifts', where('openedAt', '>=', D1), where('openedAt', '<', D2), orderBy('openedAt', 'desc'), limit(3)));
  eq(a.docs.length, 3, 'page 1');
  const b = await assertSucceeds(Q(m, 'shops/shopa/shifts', where('openedAt', '>=', D1), where('openedAt', '<', D2), orderBy('openedAt', 'desc'), startAfter(a.docs[2]), limit(3)));
  eq(b.docs.length >= 1 && b.docs[0].id !== a.docs[2].id, true, 'cursor moves on');
  await assertSucceeds(Q(m, 'shops/shopa/ledger', where('cid', '==', 'k1'), where('t', '>=', D1), where('t', '<', D2), orderBy('t', 'desc'), limit(21)));
  await assertSucceeds(Q(m, 'shops/shopa/sales', where('t', '>=', D1), where('t', '<', D2), orderBy('t', 'desc'), limit(21)));
  await assertSucceeds(Q(m, 'shops/shopa/sales', where('shiftId', '==', 'old')));                    // legacy-shift total: per shift, not all sales
  await assertFails(Q(m, 'shops/shopb/shifts', orderBy('openedAt', 'desc'), limit(3)));                // other shop
  await assertFails(Q(mgrB(), 'shops/shopa/shifts', orderBy('openedAt', 'desc'), limit(3)));
});
test('PAGED QUERIES (P1): a cashier can page ONLY his own shifts/sales (uid filter required); ledger needs the permission', async () => {
  await seedPaging(); const c = cas1();
  const s = await assertSucceeds(Q(c, 'shops/shopa/shifts', where('uid', '==', 'casA1'), where('openedAt', '>=', D1), where('openedAt', '<', D2), orderBy('openedAt', 'desc'), limit(21)));
  eq(s.docs.every((d) => d.data().uid === 'casA1'), true, 'only own shifts');
  await assertFails(Q(c, 'shops/shopa/shifts', orderBy('openedAt', 'desc'), limit(21)));                // all shifts: refused
  await assertFails(Q(c, 'shops/shopa/shifts', where('uid', '==', 'casA2'), orderBy('openedAt', 'desc'), limit(21)));   // someone else's
  await assertSucceeds(Q(c, 'shops/shopa/sales', where('uid', '==', 'casA1'), where('t', '>=', D1), where('t', '<', D2), orderBy('t', 'desc'), limit(21)));
  await assertSucceeds(Q(c, 'shops/shopa/sales', where('shiftId', '==', 'old'), where('uid', '==', 'casA1')));   // legacy close: own sales of that shift
  await assertFails(Q(c, 'shops/shopa/sales', where('t', '>=', D1), orderBy('t', 'desc'), limit(21)));  // all sales: refused
  await assertFails(Q(c, 'shops/shopa/sales', where('shiftId', '==', 'old')));
  await assertFails(Q(c, 'shops/shopa/ledger', where('cid', '==', 'k1'), orderBy('t', 'desc'), limit(21)));   // no customersView
  await casWith({ customersView: true });
  await assertSucceeds(Q(cas1(), 'shops/shopa/ledger', where('cid', '==', 'k1'), orderBy('t', 'desc'), limit(21)));
  await assertFails(Q(cas1(), 'shops/shopb/ledger', where('cid', '==', 'k1'), orderBy('t', 'desc'), limit(21)));
});
const RP = (db, id, o = {}) => {   // exactly what the app's restore writes for one product
  const b = writeBatch(db), a = o.aid ?? `ra_${id}`, q = o.qty ?? 3;
  b.set(D(db, `shops/shopa/audit/${a}`), { kind: 'product-create', target: id, detail: { name: 'X', restored: true }, by: 'MGRA', uid: o.uid ?? 'mgrA', t: serverTimestamp() });
  b.set(D(db, `shops/shopa/products/${id}`), { name: o.name ?? 'مستعاد', code: '9', price: o.price ?? 7, qty: q, active: true, updatedAt: serverTimestamp(), lastAudit: a });
  b.set(D(db, `shops/shopa/costHistory/${a}_${id}`), { pid: id, cost: 4, lastAudit: a, by: 'MGRA', uid: o.uid ?? 'mgrA', t: serverTimestamp() });
  if (q > 0) b.set(D(db, `shops/shopa/stockMoves/${a}_${id}`), { pid: id, name: 'X', delta: o.delta ?? q, reason: 'initial', ref: a, by: 'MGRA', uid: o.uid ?? 'mgrA', t: serverTimestamp() });
  return b;
};
test('RESTORE (P1): a restored product is created with its original id + audit + cost + initial stock move; replay and overwrite are refused', async () => {
  await assertSucceeds(RP(mgrA(), 'pRest').commit());
  eq(await qtyOf('pRest'), 3, 'restored qty');
  await assertFails(RP(mgrA(), 'pRest', { aid: 'again' }).commit());                              // same id again: no overwrite, no duplicate
  await assertFails(RP(mgrA(), 'p1', { aid: 'ov', qty: 99 }).commit());                           // existing product p1 cannot be replaced through a restore-shaped write
  eq(await qtyOf('p1'), 5, 'existing stock untouched');
  await assertFails(RP(mgrA(), 'pBadQty', { qty: -1 }).commit());
  await assertFails(RP(mgrA(), 'pBadMove', { delta: 100 }).commit());                             // movement must equal the restored quantity
  await assertFails(RP(mgrA(), 'pForged', { uid: 'casA1' }).commit());                            // audit written in another user's name
  await assertFails(RP(cas1(), 'pCas').commit());                                                 // cashiers cannot restore
  await assertFails(RP(cas2(), 'pCas2').commit());
  await assertFails(RP(mgrB(), 'pOther').commit());                                               // other shop's manager
  eq(await exists('shops/shopa/products/pCas'), false);
});
const RC1 = (db, id, o = {}) => {
  const b = writeBatch(db);
  b.set(D(db, `shops/shopa/customers/${id}`), { name: 'عميل مستعاد', phone: '700', creditEnabled: o.credit ?? false, closed: false, updatedAt: serverTimestamp(), createdAt: serverTimestamp() });
  b.set(D(db, `shops/shopa/customerAccounts/${id}`), { balance: o.balance ?? 0 });
  return b;
};
test('RESTORE (P1): a restored customer starts with balance 0; a restored debt (non-zero balance) or overwrite of an existing customer is refused', async () => {
  await assertSucceeds(RC1(mgrA(), 'kRest').commit());
  eq(await balOf('kRest'), 0, 'balance 0');
  await assertFails(RC1(mgrA(), 'kRest2', { balance: 50 }).commit());                             // cannot create a debt out of thin air
  await assertFails(RC1(mgrA(), 'k1').commit());                                                   // existing customer k1 (balance 50) cannot be overwritten
  eq(await balOf('k1'), 50, 'existing debt untouched');
  await assertFails(RC1(mgrB(), 'kOther').commit());
});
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

// ============================ J. accounting add-ons: rates, cash moves, suppliers, customer opening balance ============================
const sdoc = async (path) => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(D(c.firestore(), path))).data(); }); return d; };
const supBal = async (id) => (await sdoc(`shops/shopa/supplierAccounts/${id}`)).balance;
const RATE = (db, cur, rate, o = {}) => setDoc(D(db, `shops/shopa/rates/${o.id ?? 'r' + Math.random().toString(36).slice(2)}`),
  { cur, rate, by: o.by ?? 'MGRA', uid: o.uid ?? 'mgrA', t: serverTimestamp(), ...(o.x || {}) });
test('RATES: manager appends exchange rates; history is immutable; cashiers, other shops and bad values are refused', async () => {
  await assertSucceeds(RATE(mgrA(), 'SAR', 140, { id: 'r1' }));
  await assertSucceeds(RATE(mgrA(), 'USD', 535.5, { id: 'r2' }));
  await assertSucceeds(getDoc(D(mgrA(), 'shops/shopa/rates/r1')));
  await assertFails(RATE(mgrA(), 'YER', 1));                       // base currency has no rate
  await assertFails(RATE(mgrA(), 'EUR', 580));                     // unknown currency
  await assertFails(RATE(mgrA(), 'SAR', 0));
  await assertFails(RATE(mgrA(), 'SAR', -3));
  await assertFails(RATE(mgrA(), 'SAR', 140, { uid: 'casA1' }));  // written in someone else's name
  await assertFails(RATE(mgrA(), 'SAR', 140, { by: 'OTHER' }));
  await assertFails(RATE(mgrA(), 'SAR', 140, { x: { t: Timestamp.fromMillis(1) } }));   // client clock
  await assertFails(RATE(cas1(), 'SAR', 140));
  await assertFails(RATE(mgrB(), 'SAR', 140));
  await assertFails(RATE(anon(), 'SAR', 140));
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/rates/r1'), { rate: 1 }));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/rates/r1')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/rates/r1')));
  await assertFails(getDoc(D(mgrB(), 'shops/shopa/rates/r1')));
});
const CM = (db, id, kind, amount, o = {}) => {
  const cur = o.cur ?? 'YER', rate = o.rate ?? 1;
  return setDoc(D(db, `shops/shopa/cashMoves/${id}`), { kind, amount, cur, rate, yer: o.yer ?? amount * rate,
    by: o.by ?? 'MGRA', uid: o.uid ?? 'mgrA', t: serverTimestamp(), ...(o.x || {}) });
};
test('CASH MOVES: manager records expense / deposit / withdrawal with the rate used at the time; consistency and identity are enforced', async () => {
  await assertSucceeds(CM(mgrA(), 'e1', 'expense', 500, { x: { cat: 'كهرباء', note: 'فاتورة' } }));
  await assertSucceeds(CM(mgrA(), 'd1', 'deposit', 1000));
  await assertSucceeds(CM(mgrA(), 'w1', 'withdraw', 20, { cur: 'SAR', rate: 140 }));            // 20 SAR @140 = 2800 YER
  await assertSucceeds(CM(mgrA(), 'w2', 'withdraw', 5, { cur: 'USD', rate: 535.5 }));
  eq((await sdoc('shops/shopa/cashMoves/w1')).yer, 2800, 'yer snapshot');
  await assertFails(CM(mgrA(), 'x1', 'expense', 20, { cur: 'SAR', rate: 140, yer: 100 }));      // YER equivalent must match amount*rate
  await assertFails(CM(mgrA(), 'x2', 'expense', 20, { rate: 2, yer: 40 }));                      // YER rate is always 1
  await assertFails(CM(mgrA(), 'x3', 'expense', 20, { cur: 'EUR', rate: 3 }));
  await assertFails(CM(mgrA(), 'x4', 'expense', 0));
  await assertFails(CM(mgrA(), 'x5', 'expense', -5));
  await assertFails(CM(mgrA(), 'x6', 'gift', 5));
  await assertFails(CM(mgrA(), 'x7', 'expense', 5, { uid: 'casA1' }));
  await assertFails(CM(mgrA(), 'x8', 'expense', 5, { x: { ref: 'e1' } }));                       // ref only for voids
  await assertFails(CM(mgrA(), 'v_fake', 'expense', 5));                                          // void ids are reserved
  await assertFails(CM(mgrA(), 'x9', 'expense', 5, { x: { note: 'x'.repeat(201) } }));
  await assertFails(CM(mgrA(), 'x10', 'expense', 5, { x: { extra: 1 } }));
  await assertFails(CM(cas1(), 'x11', 'expense', 5));                                             // cashier
  await assertFails(CM(mgrB(), 'x12', 'expense', 5));                                             // other shop
  await assertFails(CM(anon(), 'x13', 'expense', 5));
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/cashMoves/e1'), { amount: 1 }));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/cashMoves/e1')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/cashMoves/e1')));
  await assertFails(getDoc(D(mgrB(), 'shops/shopa/cashMoves/e1')));
});
test('CASH MOVES: a mistaken entry is cancelled by ONE mirroring void entry (v_<id>); never deleted', async () => {
  await assertSucceeds(CM(mgrA(), 'e2', 'expense', 300, { x: { cat: 'نقل' } }));
  await assertFails(CM(mgrA(), 'v_e2', 'void', 299, { x: { ref: 'e2' } }));                      // amount must mirror
  await assertFails(CM(mgrA(), 'v_e2', 'void', 300, { cur: 'SAR', rate: 1, x: { ref: 'e2' } })); // currency must mirror
  await assertFails(CM(mgrA(), 'v_zz', 'void', 300, { x: { ref: 'e2' } }));                       // id must be v_<ref>
  await assertFails(CM(mgrA(), 'v_nope', 'void', 300, { x: { ref: 'nope' } }));                   // original must exist
  await assertFails(CM(mgrA(), 'v_e2', 'void', 300));                                              // ref is required
  await assertFails(CM(cas1(), 'v_e2', 'void', 300, { x: { ref: 'e2' } }));
  await assertSucceeds(CM(mgrA(), 'v_e2', 'void', 300, { x: { ref: 'e2' } }));
  await assertFails(CM(mgrA(), 'v_e2', 'void', 300, { x: { ref: 'e2' } }));                       // one void per entry
  await assertFails(CM(mgrA(), 'v_v_e2', 'void', 300, { x: { ref: 'v_e2' } }));                   // no void of a void
  eq(await exists('shops/shopa/cashMoves/e2'), true, 'original kept');
});
test('SUPPLIERS: manager creates supplier + zero account atomically; cashiers/other shops refused', async () => {
  await assertSucceeds(SUP(mgrA(), 'm1').commit());
  eq(await supBal('m1'), 0);
  await assertFails(SUP(mgrA(), 'm2', { balance: 100 }).commit());                                // no debt out of thin air
  await assertFails(SUP(cas1(), 'm3').commit());
  await assertFails(SUP(mgrB(), 'm4').commit());
  await assertFails(SUP(mgrA(), 'm1').commit());                                                  // cannot recreate / reset an existing supplier
  await assertFails(setDoc(D(mgrA(), 'shops/shopa/supplierAccounts/m5'), { balance: 0 }));       // account without supplier
  await assertFails(getDoc(D(cas1(), 'shops/shopa/suppliers/m1')));
  await assertFails(getDoc(D(cas1(), 'shops/shopa/supplierAccounts/m1')));
  await assertFails(getDoc(D(mgrB(), 'shops/shopa/suppliers/m1')));
  await assertSucceeds(getDoc(D(mgrA(), 'shops/shopa/suppliers/m1')));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/suppliers/m1')));
});
test('SUPPLIERS: purchases raise and payments lower the balance atomically with an immutable ledger entry (foreign currency uses the stored rate)', async () => {
  await assertSucceeds(SUP(mgrA(), 'm1').commit());
  await assertSucceeds(SL(mgrA(), 'm1', 'L1', 'purchase', 1000, { led: { inv: 'INV-7' } }).commit());
  eq(await supBal('m1'), 1000);
  await assertSucceeds(SL(mgrA(), 'm1', 'L2', 'purchase', 10, { cur: 'SAR', rate: 140 }).commit());   // 1400 YER
  eq(await supBal('m1'), 2400);
  await assertSucceeds(SL(mgrA(), 'm1', 'L3', 'payment', 400).commit());
  eq(await supBal('m1'), 2000);
  await assertSucceeds(SL(mgrA(), 'm1', 'L4', 'payment', 2000).commit());
  eq(await supBal('m1'), 0);
  await assertFails(SL(mgrA(), 'm1', 'L5', 'payment', 1).commit());                               // overpay would make the balance negative
  eq(await supBal('m1'), 0);
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/supplierLedger/L1'), { amount: 1 }));
  await assertFails(deleteDoc(D(mgrA(), 'shops/shopa/supplierLedger/L1')));
});
test('SUPPLIERS: no forged balance, no replay, no mismatched ledger, identity from the server', async () => {
  await assertSucceeds(SUP(mgrA(), 'm1').commit());
  await assertSucceeds(SL(mgrA(), 'm1', 'L1', 'purchase', 1000).commit());
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/supplierAccounts/m1'), { balance: 0 }));      // balance without a ledger entry
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/supplierAccounts/m1'), { balance: 0, lastEntry: 'ghost' }));
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 500, { delta: 5000 }).commit());            // account moved more than the entry
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 500, { delta: -500 }).commit());           // wrong direction
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 500, { last: 'other' }).commit());         // marker does not point at the entry
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 500, { yer: 1 }).commit());                 // yer must equal amount*rate
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 500, { led: { uid: 'casA1' } }).commit());
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 500, { led: { by: 'X' } }).commit());
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 500, { led: { type: 'refund' } }).commit());
  await assertFails(SL(mgrA(), 'm1', 'L2', 'purchase', 0).commit());
  await assertFails(SL(cas1(), 'm1', 'L2', 'purchase', 500).commit());                            // cashier
  await assertFails(SL(mgrB(), 'm1', 'L2', 'purchase', 500).commit());                            // other shop
  await assertFails(SL(mgrA(), 'm1', 'L1', 'purchase', 1000).commit());                           // replaying L1 never double-counts
  eq(await supBal('m1'), 1000, 'balance untouched by every refused write');
});
test('SUPPLIERS: closing needs a zero balance; a closed supplier takes no new purchases; reopening works', async () => {
  const touch = (db, id, f) => updateDoc(D(db, `shops/shopa/suppliers/${id}`), { updatedAt: serverTimestamp(), ...f });
  await assertSucceeds(SUP(mgrA(), 'm1').commit());
  await assertSucceeds(SL(mgrA(), 'm1', 'L1', 'purchase', 100).commit());
  await assertFails(touch(mgrA(), 'm1', { closed: true }));                                       // owes money
  await assertSucceeds(touch(mgrA(), 'm1', { name: 'مورد جديد', phone: '777' }));
  await assertSucceeds(SL(mgrA(), 'm1', 'L2', 'payment', 100).commit());
  await assertFails(touch(cas1(), 'm1', { closed: true }));
  await assertSucceeds(touch(mgrA(), 'm1', { closed: true }));
  await assertFails(SL(mgrA(), 'm1', 'L3', 'purchase', 50).commit());
  await assertSucceeds(touch(mgrA(), 'm1', { closed: false }));
  await assertSucceeds(SL(mgrA(), 'm1', 'L3', 'purchase', 50).commit());
  await assertFails(touch(mgrA(), 'm1', { createdAt: serverTimestamp() }));                       // createdAt immutable
});
test('OPENING BALANCE: manager sets a customer\'s pre-app debt once; it joins the statement and the balance; nobody else can', async () => {
  await assertSucceeds(OP(mgrA(), 'k0', 250).commit());
  eq(await balOf('k0'), 250);
  await assertFails(OP(mgrA(), 'k0', 100).commit());                                              // only once (id o_k0 exists)
  await assertFails(OP(mgrA(), 'k0', 100, { id: 'o_k0b' }).commit());                             // id must be o_<cid>
  eq(await balOf('k0'), 250);
  await assertFails(OP(cas1(), 'kNo', 100, { by: 'CAS1', uid: 'casA1' }).commit());               // cashier (even with permissions)
  await assertFails(OP(mgrA(), 'kClosed', 100).commit());                                         // closed account
  await assertFails(OP(mgrA(), 'k1', 100, { ref: 'zzz' }).commit());                              // ref must be the customer
  await assertFails(OP(mgrA(), 'k1', 100, { delta: 999 }).commit());                              // account moved more than the entry
  await assertFails(OP(mgrA(), 'k1', 100, { delta: -100 }).commit());
  await assertFails(OP(mgrA(), 'k1', 100, { uid: 'casA1' }).commit());
  await assertFails(OP(mgrB(), 'k1', 100).commit());                                              // other shop
  eq(await balOf('k1'), 50, 'existing debt untouched');
  await assertSucceeds(OP(mgrA(), 'k1', 100).commit());
  eq(await balOf('k1'), 150);
});
const SUP = (db, id, o = {}) => {
  const b = writeBatch(db);
  b.set(D(db, `shops/shopa/suppliers/${id}`), { name: 'مورد ' + id, closed: false, updatedAt: serverTimestamp(), createdAt: serverTimestamp(), ...(o.sup || {}) });
  b.set(D(db, `shops/shopa/supplierAccounts/${id}`), { balance: o.balance ?? 0 });
  return b;
};
const SL = (db, sid, eid, type, amount, o = {}) => {
  const b = writeBatch(db); const cur = o.cur ?? 'YER', rate = o.rate ?? 1, yer = o.yer ?? amount * rate;
  b.set(D(db, `shops/shopa/supplierLedger/${eid}`), { sid, type, amount, cur, rate, yer, by: 'MGRA', uid: 'mgrA', t: serverTimestamp(), ...(o.led || {}) });
  b.update(D(db, `shops/shopa/supplierAccounts/${sid}`), { balance: increment(o.delta ?? (type === 'purchase' ? yer : -yer)), lastEntry: o.last ?? eid });
  return b;
};
const OP = (db, cid, amount, o = {}) => {
  const b = writeBatch(db); const id = o.id ?? 'o_' + cid;
  b.set(D(db, `shops/shopa/ledger/${id}`), { cid, type: 'opening', amount, ref: o.ref ?? cid, by: o.by ?? 'MGRA', uid: o.uid ?? 'mgrA', t: serverTimestamp() });
  b.update(D(db, `shops/shopa/customerAccounts/${cid}`), { balance: increment(o.delta ?? amount), lastEntry: id });
  return b;
};

// ============================ K. multi-unit products (units stored on the product; qty stays in base pieces) ============================
const U = (o = {}) => ({ name: 'كرتون', f: 12, ...o });
const mkProd = (db, id, extra = {}, aid = 'au1') => {
  const b = writeBatch(db);
  b.set(D(db, `shops/shopa/audit/${aid}`), auditDoc('product-create', id));
  b.set(D(db, `shops/shopa/products/${id}`), { name: 'منتج ' + id, code: 'c' + id, price: 5, qty: 0, active: true, updatedAt: serverTimestamp(), lastAudit: aid, ...extra });
  return b;
};
test('UNITS: manager creates a product with a base unit and up to 3 valid units; bad shapes are refused', async () => {
  await assertSucceeds(mkProd(mgrA(), 'u1', { unit: 'حبة', units: [U(), U({ name: 'علبة', f: 6, code: '9001' })] }).commit());
  await assertSucceeds(mkProd(mgrA(), 'u2', { units: [] }, 'au2').commit());
  await assertSucceeds(mkProd(mgrA(), 'u3', { units: [U({ name: 'a' }), U({ name: 'b', f: 2 }), U({ name: 'c', f: 100000 })] }, 'au3').commit());
  const bad = [[U({ name: '' })], [U({ f: 1 })], [U({ f: 12.5 })], [U({ f: '12' })], [U({ f: 100001 })], [U({ name: 'x'.repeat(21) })],
    [U({ code: 'x'.repeat(65) })], [U({ code: 5 })], [U({ extra: 1 })], [{ name: 'كرتون' }], ['كرتون'], [U(), U({ name: 'b' }), U({ name: 'c' }), U({ name: 'd' })], 'كرتون', { name: 'x', f: 3 }];
  let i = 0; for (const units of bad) await assertFails(mkProd(mgrA(), 'ub' + i, { units }, 'aub' + (i++)).commit());
  await assertFails(mkProd(mgrA(), 'ub20', { unit: '' }, 'aub20').commit());
  await assertFails(mkProd(mgrA(), 'ub21', { unit: 'x'.repeat(21) }, 'aub21').commit());
  await assertFails(mkProd(mgrA(), 'ub22', { unit: 5 }, 'aub22').commit());
  await assertFails(mkProd(cas1(), 'uc1', { units: [U()] }).commit());                       // cashier cannot create products
  await assertFails(mkProd(mgrB(), 'uc2', { units: [U()] }).commit());                       // other shop
});
test('UNITS: only the manager edits units, with an audit doc; cashiers and other shops cannot', async () => {
  await assertSucceeds(editBatch(mgrA(), 'p1', { unit: 'حبة', units: [U()], updatedAt: serverTimestamp() }).commit());
  await assertSucceeds(editBatch(mgrA(), 'p1', { units: [], updatedAt: serverTimestamp() }, { aid: 'a2' }).commit());
  await assertFails(editBatch(mgrA(), 'p1', { units: [U({ f: 0 })], updatedAt: serverTimestamp() }, { aid: 'a3' }).commit());
  await assertFails(editBatch(mgrA(), 'p1', { units: [U()], updatedAt: serverTimestamp() }, { aid: 'a4', noAuditRef: true }).commit());   // no audit reference
  await assertFails(updateDoc(D(mgrA(), 'shops/shopa/products/p1'), { units: [U()] }));                                                    // no audit at all
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/products/p1'), { units: [U()] }));
  await assertFails(updateDoc(D(cas1(), 'shops/shopa/products/p1'), { unit: 'x' }));
  await assertFails(editBatch(mgrB(), 'p1', { units: [U()], updatedAt: serverTimestamp() }, { aid: 'a5' }).commit());
});
test('UNITS: selling a whole carton is an ordinary sale of f base pieces at the base price (no rule change); units are read-only to cashiers during a sale', async () => {
  await env.withSecurityRulesDisabled(async (c) => setDoc(D(c.firestore(), 'shops/shopa/products/pu'), { name: 'مياه', code: '555', price: 2, qty: 30, active: true, unit: 'حبة', units: [U()] }));
  await assertSucceeds(saleBatch(cas1(), 'sUnit1', 'casA1', 'CAS1', [{ pid: 'pu', p: 2, q: 12 }]).commit());      // 1 carton = 12 pieces
  eq((await sdoc('shops/shopa/products/pu')).qty, 18, 'stock in base pieces');
  eq((await sdoc('shops/shopa/products/pu')).units[0].f, 12, 'units untouched by the sale');
  await assertFails(saleBatch(cas1(), 'sUnit2', 'casA1', 'CAS1', [{ pid: 'pu', p: 24, q: 1 }]).commit());          // a carton priced as one piece is refused
  await assertFails(saleBatch(cas1(), 'sUnit3', 'casA1', 'CAS1', [{ pid: 'pu', p: 2, q: 19 }]).commit());          // cannot sell more than the stock in pieces
  eq((await sdoc('shops/shopa/products/pu')).qty, 18, 'refused sales change nothing');
});

// ============================ L. payment methods (card / transfer), invoice discount, new permissions ============================
const sale1 = (db, id, uid, by, over = {}, qty = 1, p = 10, extra = {}) => saleBatch(db, id, uid, by, [{ ...P1, p, q: qty }], { ...over, ...extra });
const cardOver = (ref = 'TX-991', pay = 'card') => ({ sale: { pay, payRef: ref }, noShiftUpdate: true });
test('CARD / TRANSFER: needs the separate "noncash" permission, a reference number, and never touches the drawer counter', async () => {
  await assertFails(sale1(cas1(), 'cd1', 'casA1', 'CAS1', cardOver()).commit());                        // default cashier: cash only
  await casWith({ noncash: true });
  await assertSucceeds(sale1(cas1(), 'cd1', 'casA1', 'CAS1', cardOver()).commit());
  await assertSucceeds(sale1(cas1(), 'cd2', 'casA1', 'CAS1', cardOver('BANK-7', 'transfer'), 1, 10).commit());
  eq((await sdoc('shops/shopa/shifts/sh_casA1')).cashSales, 0, 'card/transfer sales add nothing to expected cash');
  eq(await qtyOf('p1'), 3, 'stock decreased for both');
  await assertFails(sale1(cas1(), 'cd3', 'casA1', 'CAS1', { sale: { pay: 'card' }, noShiftUpdate: true }).commit());                     // no reference
  await assertFails(sale1(cas1(), 'cd4', 'casA1', 'CAS1', { sale: { pay: 'card', payRef: '' }, noShiftUpdate: true }).commit());          // empty reference
  await assertFails(sale1(cas1(), 'cd5', 'casA1', 'CAS1', { sale: { pay: 'card', payRef: 'x'.repeat(41) }, noShiftUpdate: true }).commit());
  await assertFails(sale1(cas1(), 'cd6', 'casA1', 'CAS1', { sale: { pay: 'cash', payRef: 'TX' } }).commit());                             // a reference only on card/transfer
  await assertFails(sale1(cas1(), 'cd7', 'casA1', 'CAS1', { sale: { pay: 'card', payRef: 'TX', cid: 'k1' }, noShiftUpdate: true }).commit()); // no customer on card
  await assertFails(sale1(cas1(), 'cd8', 'casA1', 'CAS1', { sale: { pay: 'crypto', payRef: 'TX' }, noShiftUpdate: true }).commit());        // unknown method
  await assertFails(sale1(cas1(), 'cd9', 'casA1', 'CAS1', { sale: { pay: 'card', payRef: 'TX', shiftId: 'sh_casA2' }, noShiftUpdate: true }).commit()); // someone else's shift
  await assertFails(sale1(cas2(), 'cd10', 'casA2', 'CAS2', cardOver()).commit());                       // casA2 has no noncash
  await assertFails(sale1(casOff(), 'cd11', 'casOff', 'OFF', cardOver()).commit());
  await casWith({ noncash: false });
  await assertFails(sale1(cas1(), 'cd12', 'casA1', 'CAS1', cardOver()).commit());                       // revoked
  await assertSucceeds(sale1(mgrA(), 'cd13', 'mgrA', 'MGRA', { sale: { pay: 'transfer', payRef: 'M-1' } }).commit());                      // manager always
  await assertFails(sale1(mgrB(), 'cd14', 'mgrA', 'MGRA', { sale: { pay: 'card', payRef: 'M-1' } }).commit());                             // other shop
});
test('DISCOUNT: needs the "discount" permission; the total is verified after the discount; the discount can never reach the subtotal', async () => {
  const d = (id, disc, total, over = {}) => sale1(cas1(), id, 'casA1', 'CAS1', { total, sale: { disc }, ...over }, 2, 10);   // 2 x 10 = 20
  await assertFails(d('ds1', 2, 18).commit());                                                          // no permission
  await casWith({ discount: true });
  await assertSucceeds(d('ds1', 2, 18).commit());
  eq((await sdoc('shops/shopa/shifts/sh_casA1')).cashSales, 18, 'drawer counter follows the discounted total');
  eq((await sdoc('shops/shopa/sales/ds1')).disc, 2, 'discount stored on the sale');
  await assertFails(d('ds2', 2, 20).commit());                                                          // discount not applied to the total
  await assertFails(d('ds3', 2, 17).commit());                                                          // over-discounted total
  await assertFails(d('ds4', 20, 0).commit());                                                          // 100% off
  await assertFails(d('ds5', 25, -5).commit());                                                         // beyond the subtotal
  await assertFails(d('ds6', 0, 20).commit());                                                          // zero discount must be omitted
  await assertFails(d('ds7', -2, 22).commit());                                                         // negative "discount" = surcharge
  await assertFails(d('ds8', '2', 18).commit());
  await assertFails(sale1(cas1(), 'ds9', 'casA1', 'CAS1', { total: 18 }, 2, 10).commit());              // lower total without a recorded discount
  eq(await qtyOf('p1'), 3, 'only the valid discounted sale changed stock');
  await casWith({ discount: false });
  await assertFails(d('ds10', 2, 18).commit());                                                         // revoked
  await assertSucceeds(sale1(mgrA(), 'ds11', 'mgrA', 'MGRA', { total: 19, sale: { disc: 1 } }, 2, 10).commit());   // manager always
});
test('DISCOUNT on a credit sale: the debt is the discounted total; mismatching ledger or balance is refused', async () => {
  await casWith({ credit: true, discount: true });
  const c = (id, ledgerAmt, balDelta) => sale1(cas1(), id, 'casA1', 'CAS1', { credit: 'k0', total: 18, sale: { disc: 2 }, ledgerAmt, balDelta }, 2, 10);
  await assertFails(c('dc1', 20, 20).commit());                                                         // debt of the undiscounted amount
  await assertFails(c('dc2', 18, 20).commit());
  await assertSucceeds(c('dc3', 18, 18).commit());
  eq(await balOf('k0'), 18);
  await assertFails(sale1(cas1(), 'dc4', 'casA1', 'CAS1', { credit: 'k0', total: 18, sale: { disc: 2, payRef: 'x' } }, 2, 10).commit());   // credit sale carries no payRef
});
const six = async () => { await env.withSecurityRulesDisabled(async (c) => { const adb = c.firestore(); for (let i = 1; i <= 6; i++) await setDoc(D(adb, `shops/shopa/products/w${i}`), { name: 'w' + i, code: 'w' + i, price: 5, qty: 10, active: true }); });
  return [1, 2, 3, 4, 5, 6].map(i => ({ pid: 'w' + i, n: 'w' + i, p: 5, q: 2 })); };                  // 60
test('BUDGET baseline: six lines cash (no discount) and six lines credit are accepted', async () => {
  const lines = await six();
  await assertSucceeds(saleBatch(cas1(), 'b1', 'casA1', 'CAS1', lines, {}).commit());
  await casWith({ credit: true });
  await assertSucceeds(saleBatch(cas1(), 'b2', 'casA1', 'CAS1', lines, { credit: 'k0' }).commit());
});
test('BUDGET: six lines + cash + discount', async () => {
  const lines = await six(); await casWith({ discount: true });
  await assertSucceeds(saleBatch(cas1(), 'b3', 'casA1', 'CAS1', lines, { total: 55, sale: { disc: 5 } }).commit());
});
test('BUDGET: six lines + card + reference (+ discount)', async () => {
  const lines = await six(); await casWith({ noncash: true, discount: true });
  await assertSucceeds(saleBatch(cas1(), 'b4', 'casA1', 'CAS1', lines, { sale: { pay: 'card', payRef: 'REF-1' }, noShiftUpdate: true }).commit());
  await assertSucceeds(saleBatch(cas1(), 'b5', 'casA1', 'CAS1', lines, { total: 55, sale: { pay: 'transfer', payRef: 'REF-2', disc: 5 }, noShiftUpdate: true }).commit());
});
test('BUDGET: credit + discount stays within the expression limit up to FOUR lines (the client splits larger credit+discount invoices)', async () => {
  const lines = (await six()).slice(0, 4); await casWith({ credit: true, discount: true });
  await assertSucceeds(saleBatch(cas1(), 'b6', 'casA1', 'CAS1', lines, { credit: 'k0', total: 35, sale: { disc: 5 } }).commit());
  eq(await balOf('k0'), 35);
});
test('BUDGET (info only): credit + discount with FIVE and SIX lines - reports the outcome, never fails', async () => {
  const all = await six(); await casWith({ credit: true, discount: true });
  for (const n of [5, 6]) {
    const lines = all.slice(0, n); const tot = n * 10 - 5;
    let ok = true; try { await assertSucceeds(saleBatch(cas1(), 'bi' + n, 'casA1', 'CAS1', lines, { credit: 'k0', total: tot, sale: { disc: 5 } }).commit()); } catch (e) { ok = false; }
    console.log('BUDGET-INFO credit+discount lines=' + n + ' accepted=' + ok);
  }
});
test('RETURN of a discounted sale refunds pro rata (what the customer really paid); the old exact rule still holds without a discount', async () => {
  await env.withSecurityRulesDisabled(async (c) => setDoc(D(c.firestore(), 'shops/shopa/sales/sD'), { t: Timestamp.fromMillis(1), uid: 'casA1', by: 'CAS1', items: [{ pid: 'p1', n: 'رز', p: 10, q: 2 }], n: 1, total: 18, disc: 2, pay: 'cash', shiftId: 'sh_casA1' }));
  await assertFails(returnBatch(mgrA(), 'rd1', { saleId: 'sD', q: 1, amount: 10 }).commit());                         // full line price: more than was paid
  await assertFails(returnBatch(mgrA(), 'rd2', { saleId: 'sD', q: 1, amount: 8 }).commit());                          // less is also a forged amount
  await assertSucceeds(returnBatch(mgrA(), 'rd3', { saleId: 'sD', q: 1, amount: 9 }).commit());                       // 10 x 18/20
  await assertSucceeds(returnBatch(mgrA(), 'rd4', { saleId: 'sD', q: 1, prev: 1, amount: 9 }).commit());
  await assertFails(returnBatch(mgrA(), 'rd5', { saleId: 'sD', q: 1, prev: 2, amount: 9 }).commit());                 // quantity cap still applies
  await assertSucceeds(returnBatch(mgrA(), 'rd6', {}).commit());                                                      // undiscounted sale s0: unchanged behaviour
  await assertFails(returnBatch(mgrA(), 'rd7', { saleId: 'sP', pid: 'p2', price: 4, q: 1, amount: 3 }).commit());
});
test('PERMS: "discount" and "noncash" can be switched on/off by the manager with an audit entry, even when the key is missing on old permission docs', async () => {
  await assertSucceeds(permBatch(mgrA(), 'casA1', 'discount', false, true).commit());
  eq((await permsOf('casA1')).discount, true);
  await assertSucceeds(permBatch(mgrA(), 'casA1', 'noncash', false, true).commit());
  await assertFails(permBatch(mgrA(), 'casA1', 'discount', false, true, { aid: 'pc2' }).commit());                    // from must be the real current value
  await assertSucceeds(permBatch(mgrA(), 'casA1', 'discount', true, false, { aid: 'pc3' }).commit());
  await assertFails(permBatch(mgrA(), 'casA1', 'admin', false, true, { aid: 'pc4' }).commit());                       // unknown permission
  await assertFails(permBatch(cas1(), 'casA1', 'discount', false, true, { aid: 'pc5' }).commit());                    // a cashier cannot grant themselves
  await assertFails(permBatch(mgrB(), 'casA1', 'noncash', true, false, { aid: 'pc6' }).commit());                     // other shop
});
