// Static guard: the migration page must never WRITE to the legacy project.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('fs');
const html = fs.readFileSync(__dirname + '/../migration/migrate.html', 'utf8');
test('legacy (oldDb/oldApp) is only ever read', () => {
  const lines = html.split('\n').filter(l => /oldDb|oldApp/.test(l));
  assert.ok(lines.length > 0);
  lines.forEach(l => assert.ok(!/\.(set|update|delete|add|batch|runTransaction)\(/.test(l), 'write on legacy: ' + l.trim()));
  assert.ok(!/oldApp\.firestore\(\)\.(doc|collection)\([^)]*\)\.(set|update|delete|add)/.test(html));
});
test('legacy db handle is not passed to any write path', () => {
  const m = html.match(/const oldDb[^;]*;/g) || []; assert.equal(m.length, 1);
  const uses = html.match(/oldDb\.[a-zA-Z]+/g) || []; uses.forEach(u => assert.equal(u, 'oldDb.collection'));
});
test('execution requires a typed confirmation and a checked box', () => {
  assert.ok(html.includes("'نفّذ الترحيل'")); assert.ok(html.includes('$(\'ok\').checked'));
});
