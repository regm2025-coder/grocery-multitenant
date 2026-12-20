// Unit tests for the weighted-average cost helper (block between COST-BEGIN / COST-END in index.html).
const test = require('node:test'); const assert = require('node:assert/strict'); const fs = require('fs'); const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const m = html.match(/\/\* COST-BEGIN[\s\S]*?\/\* COST-END \*\//); assert.ok(m, 'cost block found');
const { avgCost } = new Function(m[0] + '; return {avgCost}')();
test('weighted average of old stock and the incoming batch', () => {
  assert.equal(avgCost(10, 5, 10, 7), 6); assert.equal(avgCost(41, 1, 41, 3), 2); assert.equal(avgCost(82, 2, 24, 3), 2.2264);
  assert.equal(avgCost(3, 10, 1, 6), 9); assert.equal(avgCost(100, 4, 1, 4), 4);
});
test('no previous stock or unknown previous cost -> the incoming cost', () => {
  assert.equal(avgCost(0, 5, 10, 7), 7); assert.equal(avgCost(-4, 5, 10, 7), 7); assert.equal(avgCost(10, null, 10, 7), 7); assert.equal(avgCost(null, 3, 5, 2), 2);
});
test('no incoming quantity -> explicit cost correction, never a division by zero', () => {
  assert.equal(avgCost(10, 5, 0, 8), 8); assert.equal(avgCost(0, 5, 0, 8), 8); assert.equal(avgCost(10, 5, -3, 8), 8);
});
test('invalid cost keeps the old one; fractions are rounded to 4 decimals; large numbers stay exact enough', () => {
  assert.equal(avgCost(10, 5, 10, -1), 5); assert.equal(avgCost(10, null, 10, NaN), 0); assert.equal(avgCost(10, 5, 10, 'x'), 5);
  assert.equal(avgCost(1, 1, 2, 1.00005), 1.0000); assert.equal(avgCost(3, 1, 3, 1.3333333), 1.1667);
  assert.equal(avgCost(100000, 1000, 100000, 3000), 2000);
});
test('average is always between the old and the incoming cost, and order of equal batches does not matter', () => {
  for (let i = 0; i < 200; i++) { const q0 = 1 + (i * 7) % 90, q1 = 1 + (i * 13) % 90, c0 = 1 + (i * 3) % 50, c1 = 1 + (i * 11) % 50;
    const a = avgCost(q0, c0, q1, c1); assert.ok(a >= Math.min(c0, c1) - 1e-4 && a <= Math.max(c0, c1) + 1e-4, `${q0} ${c0} ${q1} ${c1} -> ${a}`);
    const b = avgCost(q1, c1, q0, c0); assert.ok(Math.abs(a - b) <= 2e-4); }
});
