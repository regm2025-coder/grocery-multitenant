// Pure unit tests for the migration transform. Needs only Node >= 18 (no npm packages).
const test = require('node:test'), assert = require('node:assert/strict');
const { transform } = require('../migration/transform.js');

const T0 = Date.parse('2026-01-01T10:00:00Z');
const legacy = () => ({
  products: [
    { id: 'p1', name: 'رز', code: '111', cost: 7, price: 10, base: 20, since: T0 - 1000 },
    { id: 'p2', name: 'سكر', code: '', cost: 3, price: 4, base: 5, since: T0 + 5000 },   // sales before `since` must NOT reduce stock
    { id: 'p3', name: 'شاي', cost: 6, price: 8, base: 1, since: 0 },
  ],
  days: {
    '2026-01-01_uidA': [
      { t: T0, by: 'ali', items: [{ pid: 'p1', n: 'رز', p: 10, c: 7, q: 3 }, { pid: 'p2', n: 'سكر', p: 4, c: 3, q: 2 }], total: 38 },
      { t: T0 + 10, by: 'ali', items: [{ pid: 'p3', n: 'شاي', p: 8, c: 6, q: 2 }], total: 16 },  // oversold -> clamp
    ],
    '2026-01-02_uidB': [
      { t: T0 + 86400000, by: 'sara', items: [{ pid: 'p1', n: 'رز', p: 10, c: 6, q: 1 }, { pid: 'gone', n: 'محذوف', p: 2, c: 1, q: 4 }], total: 18 },
    ],
  },
});

test('stock = base - sold since `since`, clamped at 0, sales before `since` ignored', () => {
  const r = transform(legacy()); const q = Object.fromEntries(r.products.map(p => [p.id, p.doc.qty]));
  assert.equal(q.p1, 20 - 3 - 1); assert.equal(q.p2, 5); assert.equal(q.p3, 0);
  assert.ok(r.report.warnings.some(w => w.id === 'p3' && /negative/.test(w.msg)));
});
test('every legacy invoice becomes exactly one sale with a deterministic id', () => {
  const r = transform(legacy()); assert.equal(r.sales.length, 3);
  assert.deepEqual(r.sales.map(s => s.id), ['L_2026-01-01_uidA_0', 'L_2026-01-01_uidA_1', 'L_2026-01-02_uidB_0']);
  assert.deepEqual(transform(legacy()).sales.map(s => s.id), r.sales.map(s => s.id));   // idempotent re-run
});
test('sales carry NO cost; costs go to the separate manager-only structure', () => {
  const r = transform(legacy());
  r.sales.forEach(s => { assert.ok(!JSON.stringify(s.doc).includes('"c"')); assert.ok(Array.isArray(s.doc.items)); assert.ok(!('cost' in s.doc)); });
  assert.deepEqual(r.sales[0].costs, { items: { p1: 7, p2: 3 } });
  r.products.forEach(p => { assert.ok(!('cost' in p.doc)); assert.equal(p.costDoc.history.length, 1); });
  assert.equal(r.products[0].costDoc.history[0].cost, 7);
});
test('totals are preserved exactly (sum of invoices old == new)', () => {
  const r = transform(legacy()); assert.equal(r.report.legacyTotal, 72); assert.equal(r.report.migratedTotal, 72);
  assert.equal(r.report.warnings.filter(w => /total differs/.test(w.msg)).length, 0);
});
test('deleted products keep their invoice lines (name, price, qty, cost)', () => {
  const s = transform(legacy()).sales[2];
  assert.deepEqual(s.doc.items.find(i => i.pid === 'gone'), { pid: 'gone', n: 'محذوف', p: 2, q: 4 }); assert.equal(s.doc.n, 2); assert.equal(s.costs.items.gone, 1);
});
test('legacy sellers are kept by name and tagged legacy', () => {
  const s = transform(legacy()).sales[2]; assert.equal(s.doc.by, 'sara'); assert.equal(s.doc.legacy, true); assert.equal(s.doc.uid, 'legacy:uidB');
});
test('malformed invoices are reported, never silently dropped', () => {
  const l = legacy(); l.days['2026-01-03_uidA'] = [{ t: 0, items: [] }, { t: T0, items: [{ pid: 'p1', p: 10, q: 0 }] }];
  const r = transform(l); assert.equal(r.report.skipped.length, 2); assert.equal(r.report.sales, 3);
});
test('input is not mutated', () => { const l = legacy(), c = JSON.stringify(l); transform(l); assert.equal(JSON.stringify(l), c); });
test('mismatching invoice total is flagged', () => {
  const l = legacy(); l.days['2026-01-01_uidA'][0].total = 99; assert.ok(transform(l).report.warnings.some(w => /total differs/.test(w.msg)));
});
