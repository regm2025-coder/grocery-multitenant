// Unit tests for the multi-unit helpers (extracted from index.html between UNITS-BEGIN / UNITS-END).
const test = require('node:test'); const assert = require('node:assert/strict'); const fs = require('fs'); const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const m = html.match(/\/\* UNITS-BEGIN[\s\S]*?\/\* UNITS-END \*\//); assert.ok(m, 'units block found');
const U = new Function(m[0] + '; return {MAX_UNITS,baseName,unitsOf,toBase,convert,breakdown,cleanUnits,findByCode}')();
const rice = { id: 'r', name: 'أرز', code: '111', unit: 'كيلو', units: [{ name: 'كيس', f: 10, code: '900' }, { name: 'طن', f: 1000 }] };
const water = { id: 'w', name: 'مياه', code: '555', units: [{ name: 'كرتون', f: 12, code: '556' }] };
const plain = { id: 'p', name: 'علكة', code: '777' };

test('toBase: whole numbers only, never negative', () => {
  assert.equal(U.toBase(3, 12), 36); assert.equal(U.toBase('2', 6), 12); assert.equal(U.toBase(0, 12), 0);
  assert.ok(Number.isNaN(U.toBase(1.5, 3)));
  assert.ok(Number.isNaN(U.toBase(0.5, 3))); assert.ok(Number.isNaN(U.toBase(-1, 12))); assert.ok(Number.isNaN(U.toBase('x', 12)));
  assert.equal(U.toBase(0.5, 12), 6);   // half a carton of 12 is a whole number of pieces
});
test('convert between units through the base unit', () => {
  assert.equal(U.convert(2, 12, 1), 24); assert.equal(U.convert(24, 1, 12), 2); assert.equal(U.convert(1, 1000, 10), 100); assert.equal(U.convert(5, 10, 10), 5);
});
test('breakdown: largest unit first, remainder in the base unit; defaults', () => {
  assert.equal(U.breakdown(50, water), '4 كرتون و2 حبة'); assert.equal(U.breakdown(12, water), '1 كرتون'); assert.equal(U.breakdown(11, water), '11 حبة');
  assert.equal(U.breakdown(0, water), '0 حبة'); assert.equal(U.breakdown(1234, rice), '1 طن و23 كيس و4 كيلو'); assert.equal(U.breakdown(7, plain), '7 حبة');
  assert.equal(U.breakdown(-5, water), '0 حبة'); assert.equal(U.breakdown('abc', water), '0 حبة');
});
test('cleanUnits: validates names, factors, codes and the limit; skips blank rows', () => {
  const ok = U.cleanUnits([{ name: 'كرتون', f: '12', code: ' 9 ' }, { name: '', f: '' }], 'حبة', []);
  assert.deepEqual(ok, { ok: true, units: [{ name: 'كرتون', f: 12, code: '9' }] });
  assert.deepEqual(U.cleanUnits([], 'حبة', []), { ok: true, units: [] });
  for (const bad of [[{ name: 'كرتون', f: 1 }], [{ name: 'كرتون', f: 12.5 }], [{ name: 'كرتون', f: '' }], [{ name: 'كرتون', f: 100001 }], [{ name: 'حبة', f: 6 }],
    [{ name: 'a', f: 2 }, { name: 'a', f: 3 }], [{ name: 'x'.repeat(21), f: 2 }], [{ name: 'a', f: 2, code: 'x'.repeat(65) }],
    [{ name: 'a', f: 2, code: '5' }, { name: 'b', f: 3, code: '5' }], [{ name: 'a', f: 2, code: '111' }],
    [{ name: 'a', f: 2 }, { name: 'b', f: 2 }, { name: 'c', f: 2 }, { name: 'd', f: 2 }]])
    assert.equal(U.cleanUnits(bad, 'حبة', ['111']).ok, false, JSON.stringify(bad));
  assert.equal(U.cleanUnits([{ name: 'a', f: 2 }, { name: 'b', f: 3 }, { name: 'c', f: 4 }], 'حبة', []).ok, true);
});
test('findByCode: base code -> 1 piece, pack code -> f pieces, unknown -> null; no cross-product leak', () => {
  const all = [rice, water, plain];
  assert.deepEqual(U.findByCode(all, '111'), { p: rice, f: 1, unit: 'كيلو' }); assert.deepEqual(U.findByCode(all, '900'), { p: rice, f: 10, unit: 'كيس' });
  assert.equal(U.findByCode(all, '556').f, 12); assert.equal(U.findByCode(all, '556').p, water); assert.equal(U.findByCode(all, '777').unit, 'حبة');
  assert.equal(U.findByCode(all, '000'), null); assert.equal(U.findByCode([], '111'), null); assert.equal(U.findByCode(all, ''), null);
});
