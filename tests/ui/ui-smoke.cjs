// UI smoke test: real index.html in real Chromium, Firebase replaced by an in-memory fake.
// Verifies UI behaviour & what each role's UI reads. It does NOT verify Firestore security rules.
const { chromium } = require('playwright'); const fs = require('fs'); const path = require('path'); const http = require('http');
const root = path.join(__dirname, '..', '..'); const shim = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
const T = { sec: 0 }; let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const E = (u, s) => `${u}@${s}.pos.invalid`;
const seed = () => {
  const ts = { ms: 1 }; const m = (s, uid, un, role, over = {}) => [`shops/${s}/members/${uid}`, { username: un, displayName: un.toUpperCase(), role, active: true, authEmail: E(un, s), mustChangePassword: false, ...over }];
  const docs = Object.fromEntries([
    ['admins/root', { x: 1 }], ['shops/shopa', { name: 'بقالة أ', active: true }], ['shops/shopb', { name: 'بقالة ب', active: true }],
    m('shopa', 'mgrA', 'mgra', 'manager'), m('shopa', 'casA1', 'cas1', 'cashier', { activeShiftId: 'shift-casA1' }),
    ['shops/shopa/shifts/shift-casA1', { uid: 'casA1', by: 'CAS1', openingCash: 100, cashSales: 0, status: 'open', openedAt: { ms: 1 }, v: 2 }],
    m('shopa', 'casNew', 'newb', 'cashier', { mustChangePassword: true }),
    ['shops/shopa/products/p1', { name: 'رز', code: '111', price: 10, qty: 5, active: true }],
    ['shops/shopa/products/p2', { name: 'سكر', code: '222', price: 4, qty: 1, active: true }],
    ...[0, 1, 2, 3, 4, 5, 6, 7].map(i => ['shops/shopa/products/m' + i, { name: 'م' + i, price: 2, qty: 9, active: true }]),
    ['shops/shopa/costHistory/h_p1_0', { pid: 'p1', cost: 7, t: { ms: 0 } }],
    ['shops/shopa/perms/casA1', { cash: true, credit: false, customersEdit: false, customersView: false, payments: false, profits: false, reports: false, closeAccount: false }], ['shops/shopa/perms/casNew', { cash: true, credit: false, customersEdit: false, customersView: false, payments: false, profits: false, reports: false, closeAccount: false }],
    ['shops/shopa/customers/k1', { name: 'أبو سعد', creditEnabled: true, closed: false }], ['shops/shopa/customerAccounts/k1', { balance: 20, lastEntry: 'seed' }],
    ['shops/shopa/customers/kNo', { name: 'ممنوع', creditEnabled: false, closed: false }], ['shops/shopa/customerAccounts/kNo', { balance: 0 }],
    ['shops/shopb/products/pb', { name: 'شاي-ب', code: '9', price: 8, qty: 9, active: true }],
  ]);
  const users = { [E('owner', 'admin')]: { uid: 'root', pass: 'rootpass1' }, [E('mgra', 'shopa')]: { uid: 'mgrA', pass: 'mgrpass12' },
    [E('cas1', 'shopa')]: { uid: 'casA1', pass: 'caspass12' }, [E('newb', 'shopa')]: { uid: 'casNew', pass: 'temp12345' } };
  return { docs, users };
};
(async () => {
  const srv = http.createServer((q, r) => { const f = path.join(root, q.url === '/' ? 'index.html' : q.url.split('?')[0]); fs.readFile(f, (e, d) => { if (e) { r.statusCode = 404; r.end(); } else { r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream'); r.end(d); } }); }).listen(0);
  const base = 'http://127.0.0.1:' + srv.address().port; const br = await chromium.launch();
  async function open() {
    const ctx = await br.newContext(); const page = await ctx.newPage();
    const S = seed(); await page.addInitScript(s => { window.__SEED = s; localStorage.setItem('fb_cfg', JSON.stringify({ apiKey: 'x', projectId: 'demo' })); }, S);
    await page.addInitScript(() => {   // test robot for the custom dialog: answers by title; window.__manual = true leaves it open
      setInterval(() => { const bg = document.querySelector('.dlg-bg:not([data-bot])'); if (!bg || window.__manual) return; bg.dataset.bot = 1;
        setTimeout(() => { const t = bg.querySelector('h3').textContent, f = bg.querySelectorAll('input');
          if (t === 'إرجاع صنف') f[1].value = 'تالف'; if (t === 'تسجيل دفعة') f[0].value = window.__payAmt;
          bg.querySelector('.dlg-ok').click(); }, 120); }, 100);
    });
    await page.route(/gstatic\.com/, r => r.fulfill({ contentType: 'text/javascript', body: /app-compat/.test(r.request().url()) ? shim : '' }));
    await page.route(/fonts\.googleapis\.com/, r => r.fulfill({ body: '' }));
    const errs = []; page.on('pageerror', e => errs.push(e.message)); page.errs = errs;
    await page.goto(base + '/'); return page;
  }
  const login = async (p, s, u, pw) => { await p.fill('#lshop', s); await p.fill('#luser', u); await p.fill('#pw', pw); await p.click('#lg'); await p.waitForTimeout(250); };
  const store = p => p.evaluate(() => ({ docs: window.__store.docs, reads: window.__store.reads, users: Object.keys(window.__store.users) }));

  // 1) wrong password -> generic message
  let p = await open(); await login(p, 'shopa', 'cas1', 'wrongpass');
  ok((await p.textContent('#lerr')).includes('بيانات الدخول غير صحيحة'), 'wrong password shows the generic message');
  // unknown shop / unknown user give the SAME message
  await login(p, 'nope', 'cas1', 'caspass12'); ok((await p.textContent('#lerr')).includes('بيانات الدخول غير صحيحة'), 'unknown shop gives the same generic message');

  // 2) cashier: UI + reads + sale
  await login(p, 'shopa', 'cas1', 'caspass12');
  const tabs = await p.$$eval('#tabsbar button', b => b.map(x => x.textContent));
  ok(JSON.stringify(tabs) === JSON.stringify(['البيع', 'فواتيري', 'الوردية']), 'cashier tabs include sales, own invoices and shift: ' + tabs);
  const html = await p.content();
  ok(!/سعر التكلفة|الفائدة|إجمالي التكلفة/.test(await p.evaluate(() => document.body.innerText)), 'cashier page text has no cost/profit wording');
  ok(await p.$eval('#inv', e => e.classList.contains('hide')) && await p.$eval('#rep', e => e.classList.contains('hide')), 'inventory & reports sections hidden for cashier');
  await p.click('.prod >> text=رز'); await p.click('#pay'); await p.waitForTimeout(300);
  let st = await store(p); const sales = Object.entries(st.docs).filter(([k]) => k.startsWith('shops/shopa/sales/'));
  ok(sales.length === 1, 'one sale document created'); const sale = sales[0] && sales[0][1];
  ok(sale && sale.uid === 'casA1' && sale.by === 'CAS1' && sale.total === 10 && sale.n === 1 && Array.isArray(sale.items) && sale.items[0].pid === 'p1' && sale.items[0].q === 1, 'sale doc has uid/by/items(list)/n/total');
  ok(sale && !JSON.stringify(sale).match(/cost|"c":|profit/i), 'sale doc contains no cost/profit');
  const sid = sales[0][0].split('/').pop();
  ok(st.docs['shops/shopa/products/p1'].qty === 4 && st.docs['shops/shopa/products/p1'].lastSale === sid && st.docs['shops/shopa/products/p1'].lastLine === 0, 'stock decremented 5->4 with lastSale/lastLine (rule contract)');
  const mv = st.docs['shops/shopa/stockMoves/' + sid + '_p1']; ok(mv && mv.delta === -1 && mv.reason === 'sale' && mv.ref === sid && mv.by === 'CAS1' && mv.line === 0, 'stock movement written: delta -1, reason sale, user, line');
  ok(st.reads.filter(r => r.as === E('cas1', 'shopa')).every(r => !/costHistory|saleCosts|stockMoves|audit|returns|saleReturns/.test(r.p) && (!/members/.test(r.p) || r.p.endsWith('/members/casA1'))), 'cashier UI never read cost/financial paths, nor any member doc except its own');
  ok(st.reads.every(r => !/shopb/.test(r.p)), 'no read touched another shop');
  // oversell: product p2 has qty 1 -> second unit refused in UI
  await p.click('.prod >> text=سكر'); await p.click('.prod >> text=سكر'); ok((await p.$eval('#toast', e => e.textContent)).includes('المخزون'), 'UI refuses more than available stock');
  await p.click('#clr');
  // server-side rejection (another device sold first) -> clear message, nothing written
  await p.click('.prod >> text=رز'); await p.evaluate(() => window.__store.failNextCommit = true); const before = (await store(p)).docs['shops/shopa/products/p1'].qty;
  await p.click('#pay'); await p.waitForTimeout(300);
  ok((await p.$eval('#toast', e => e.textContent)).includes('تغيّر المخزون') && (await store(p)).docs['shops/shopa/products/p1'].qty === before, 'rejected sale shows the stock-changed message and writes nothing');
  ok((await p.evaluate(() => JSON.parse(localStorage.getItem('pend_shopa_casA1') || '[]').length)) === 0, 'rejected sale is not left pending; items are back in the cart');
  await p.click('#clr');
  // network failure (nothing applied): invoice kept with a fixed id; retry sends the SAME id; stock decremented once
  await p.click('.prod >> text=رز'); await p.evaluate(() => window.__store.failNextCommit = 'unavailable'); const q0 = (await store(p)).docs['shops/shopa/products/p1'].qty;
  await p.click('#pay'); await p.waitForTimeout(400);
  let pend = await p.evaluate(() => JSON.parse(localStorage.getItem('pend_shopa_casA1') || '[]'));
  ok(pend.length === 1 && (await store(p)).docs['shops/shopa/products/p1'].qty === q0, 'network failure: invoice kept pending, stock untouched');
  ok(!(await p.$eval('#pend', e => e.classList.contains('hide'))), 'pending banner is visible');
  await p.click('#pendb'); await p.waitForTimeout(400);
  st = await store(p); ok(st.docs['shops/shopa/products/p1'].qty === q0 - 1 && Object.keys(st.docs).filter(k => k === 'shops/shopa/sales/' + pend[0].id).length === 1, 'retry committed once with the original invoice id');
  // lost acknowledgement (server applied the sale but the reply never arrived): must NOT resend, must NOT double-deduct
  await p.click('.prod >> text=رز'); await p.evaluate(() => window.__store.loseAckNextCommit = true); const q1 = (await store(p)).docs['shops/shopa/products/p1'].qty;
  const salesBefore = Object.keys((await store(p)).docs).filter(k => k.startsWith('shops/shopa/sales/')).length;
  await p.click('#pay'); await p.waitForTimeout(500);
  st = await store(p); ok(st.docs['shops/shopa/products/p1'].qty === q1 - 1 && Object.keys(st.docs).filter(k => k.startsWith('shops/shopa/sales/')).length === salesBefore + 1, 'lost ack: exactly one sale, stock decremented once');
  ok((await p.evaluate(() => JSON.parse(localStorage.getItem('pend_shopa_casA1') || '[]').length)) === 0, 'lost ack: nothing left pending');
  // basket larger than 6 lines is split into several independent invoices
  const beforeSplit = Object.keys((await store(p)).docs).filter(k => k.startsWith('shops/shopa/sales/')).length;
  for (let i = 0; i < 8; i++) await p.click('.prod >> text=م' + i); await p.click('#pay'); await p.waitForTimeout(600);
  st = await store(p); const split = Object.entries(st.docs).filter(([k]) => k.startsWith('shops/shopa/sales/')).slice(beforeSplit);
  ok(split.length === 2 && split.every(([, v]) => v.items.length <= 6) && split.reduce((a, [, v]) => a + v.n, 0) === 8, '8-line basket split into 2 invoices of <= 6 lines');
  ok([0, 1, 2, 3, 4, 5, 6, 7].every(i => st.docs['shops/shopa/products/m' + i].qty === 8), 'all 8 products decremented exactly once');
  await p.click('#tabsbar button >> text=فواتيري'); await p.waitForTimeout(300);
  const mineTotal = Object.entries((await store(p)).docs).filter(([k, v]) => k.startsWith('shops/shopa/sales/') && v.uid === 'casA1').reduce((a, [, v]) => a + v.total, 0);
  ok(+(await p.textContent('#mtot')).replace(/,/g, '') === mineTotal && mineTotal > 10, 'my invoices total = sum of my sales only (' + mineTotal + ')');
  ok(p.errs.length === 0, 'no JS errors (cashier): ' + p.errs.join('|'));

  // 3) manager: sees cost & profit; creates a cashier
  await p.click('#out'); await login(p, 'shopa', 'mgra', 'mgrpass12');
  const mt = await p.$$eval('#tabsbar button', b => b.map(x => x.textContent)); ok(mt.includes('التقارير') && mt.includes('المخزون') && mt.includes('الحسابات') && mt.includes('الورديات'), 'manager tabs include shift history: ' + mt);
  await p.click('#tabsbar button >> text=الورديات'); await p.waitForTimeout(250);
  ok((await p.textContent('#shiftHistory')).includes('CAS1'), 'manager can view cashier shift history');
  await p.click('#tabsbar button >> text=التقارير'); await p.waitForTimeout(400);
  const day = await p.$eval('#day', e => e.value); ok(!!day, 'report date defaults to today');
  // expected figures computed independently from the stored sales: cost of رز = 7 (history), others have no cost record
  const allSales = Object.entries((await store(p)).docs).filter(([k]) => k.startsWith('shops/shopa/sales/')).map(([, v]) => v);
  const expT = allSales.reduce((a, v) => a + v.total, 0), expC = allSales.reduce((a, v) => a + v.items.reduce((b, i) => b + (i.pid === 'p1' ? 7 * i.q : 0), 0), 0);
  const num = async id => +(await p.textContent(id)).replace(/,/g, '');
  ok(await num('#rt') === expT && await num('#rk') === expC && await num('#rf') === expT - expC && await num('#rret') === 0, `manager report: sales ${expT}, cost ${expC}, profit ${expT - expC} (cost from history)`);
  // ----- returns (manager): stock back up, ledger + audit + counter written, report nets the refund
  await p.click('#tabsbar button >> text=المرتجعات'); await p.waitForTimeout(400);
  const qBefore = (await store(p)).docs['shops/shopa/products/p1'].qty;
  await p.click('#rlist .inv-card:has-text("رز") button >> nth=0'); await p.waitForTimeout(500);
  st = await store(p); const retId = Object.keys(st.docs).find(k => k.startsWith('shops/shopa/returns/')); const rid = retId && retId.split('/').pop();
  ok(rid && st.docs['shops/shopa/products/p1'].qty === qBefore + 1 && st.docs[retId].q === 1 && st.docs[retId].amount === 10 && st.docs[retId].by === 'MGRA', 'return: stock +1, return doc with refund amount and user');
  ok(st.docs['shops/shopa/stockMoves/' + rid + '_p1'].reason === 'return' && st.docs['shops/shopa/audit/' + rid].kind === 'return' && Object.keys(st.docs).some(k => /saleReturns\/.+_p1$/.test(k)), 'return: movement (reason return) + audit + per-line counter written');
  await p.click('#tabsbar button >> text=التقارير'); await p.waitForTimeout(400);
  ok(await num('#rret') === 10 && await num('#rt') === expT - 10 && await num('#rk') === expC - 7, 'report nets the return: sales -10, cost -7 (return not counted as profit)');
  // ----- audited price edit + manual stock adjustment with reason
  await p.click('#tabsbar button >> text=المخزون'); await p.waitForTimeout(300);
  const row = p.locator('#ib tr', { hasText: 'سكر' }); await row.locator('input').nth(2).fill('5'); await row.locator('input').nth(2).dispatchEvent('change'); await p.waitForTimeout(400);
  st = await store(p); const au = Object.entries(st.docs).filter(([k]) => k.startsWith('shops/shopa/audit/')).map(([, v]) => v);
  ok(st.docs['shops/shopa/products/p2'].price === 5 && au.some(a => a.kind === 'product-edit' && a.target === 'p2' && a.detail.field === 'price' && a.detail.from === 4 && a.detail.to === 5), 'price edit wrote an audit entry (from 4 to 5)');
  await row.locator('input').nth(1).fill('2.5'); await row.locator('input').nth(1).dispatchEvent('change'); await p.waitForTimeout(400);
  st = await store(p); const ce = Object.values(st.docs).filter(v => v.pid === 'p2' && typeof v.cost === 'number');
  ok(ce.length === 1 && ce[0].cost === 2.5 && Object.keys(st.docs).filter(k => k.startsWith('shops/shopa/costHistory/')).length >= 2, 'cost change appended a costHistory entry (history never rewritten)');
  await row.locator('input').nth(3).fill('11'); await row.locator('input').nth(3).dispatchEvent('change'); await p.waitForTimeout(500);
  st = await store(p); const adj = Object.entries(st.docs).find(([k, v]) => k.startsWith('shops/shopa/stockMoves/') && v.pid === 'p2' && v.reason === 'correction');
  ok(st.docs['shops/shopa/products/p2'].qty === 11 && adj && adj[1].delta === 11 - 1 && adj[1].by === 'MGRA', 'manual stock change: qty 11, movement delta +10 with reason and user');
  ok(Object.values(st.docs).some(v => v.kind === 'stock-adjust' && v.target === 'p2'), 'manual stock change wrote an audit entry');
  await p.click('#tabsbar button >> text=السجل'); await p.waitForTimeout(400);
  ok((await p.locator('#lmv tr').count()) >= 3 && (await p.locator('#lau tr').count()) >= 3, 'log tab lists movements and audit entries');
  await p.click('#tabsbar button >> text=الحسابات'); await p.fill('#anm', 'علي'); await p.fill('#aun', 'ali'); await p.fill('#apw', 'Temp12345'); await p.click('#aadd'); await p.waitForTimeout(400);
  st = await store(p); const mem = Object.entries(st.docs).find(([k, v]) => k.startsWith('shops/shopa/members/') && v.username === 'ali');
  ok(mem && st.docs['shops/shopa/audit/' + mem[1].lastAudit] && st.docs['shops/shopa/audit/' + mem[1].lastAudit].kind === 'member-create', 'account creation wrote its audit entry');
  ok(mem && mem[1].role === 'cashier' && mem[1].authEmail === E('ali', 'shopa') && mem[1].mustChangePassword === true && mem[1].active === true, 'cashier member doc created (role/authEmail/mustChange/active)');
  ok(st.users.includes(E('ali', 'shopa')), 'Auth user created via secondary app; manager stays signed in: ' + (await p.textContent('#st')));
  ok(!JSON.stringify(st.docs).includes('Temp12345'), 'temporary password is never stored in Firestore');
  // disable cashier
  await p.click('#alist .inv-card:has-text("ali") >> text=تعطيل'); await p.waitForTimeout(300);
  st = await store(p); ok(st.docs[mem[0]].active === false && st.docs['shops/shopa/audit/' + st.docs[mem[0]].lastAudit].kind === 'member-update', 'manager can disable a cashier, with an audit entry');
  // add a product with cost => cost goes to productCosts, never into the product doc
  await p.click('#tabsbar button >> text=المخزون'); await p.fill('#pn', 'زيت'); await p.fill('#pc', '12'); await p.fill('#pp', '15'); await p.fill('#pq', '6'); await p.click('#padd'); await p.waitForTimeout(400);
  st = await store(p); const np = Object.entries(st.docs).find(([k, v]) => k.startsWith('shops/shopa/products/') && v.name === 'زيت');
  ok(np && !('cost' in np[1]) && np[1].qty === 6 && np[1].price === 15 && np[1].lastAudit, 'new product doc has no cost field and points at its audit entry');
  ok(st.docs['shops/shopa/stockMoves/' + np[1].lastAudit + '_' + np[0].split('/').pop()].reason === 'initial' && st.docs['shops/shopa/audit/' + np[1].lastAudit].kind === 'product-create', 'new product: opening-stock movement + product-create audit');
  const ch = st.docs['shops/shopa/costHistory/' + np[1].lastAudit + '_' + np[0].split('/').pop()]; ok(ch && ch.cost === 12 && ch.lastAudit === np[1].lastAudit && ch.by === 'MGRA', 'cost stored as an append-only costHistory entry linked to its audit (manager-only path)');
  ok(p.errs.length === 0, 'no JS errors (manager): ' + p.errs.join('|'));


  // 4) forced password change on first login
  await p.click('#out'); await login(p, 'shopa', 'newb', 'temp12345');
  ok(!(await p.$eval('#chg', e => e.classList.contains('hide'))), 'first login shows the change-password screen');
  await p.fill('#np1', 'short'); await p.fill('#np2', 'short'); await p.click('#npb'); ok((await p.textContent('#nperr')).includes('8'), 'weak new password rejected');
  await p.fill('#np1', 'MyNewPass123'); await p.fill('#np2', 'MyNewPass123'); await p.click('#npb'); await p.waitForTimeout(400);
  st = await store(p); ok(st.docs['shops/shopa/members/casNew'].mustChangePassword === false && !(await p.$eval('#sell', e => e.classList.contains('hide'))), 'after change: flag cleared and app opens');

  // 5) disabled account is refused at login
  await p.click('#out'); await login(p, 'shopa', 'ali', 'Temp12345'); ok((await p.textContent('#lerr')).includes('غير مفعّل') && !(await p.$eval('#login', e => e.classList.contains('hide'))), 'disabled cashier is refused and signed out');

  // 6) super admin: only shops tab, creates a shop + first manager, never reads shop business data
  await p.click('#lg').catch(() => { }); await login(p, 'admin', 'owner', 'rootpass1');
  const rt = await p.$$eval('#tabsbar button', b => b.map(x => x.textContent)); ok(JSON.stringify(rt) === JSON.stringify(['المحلات']), 'super admin tabs = [shops]');
  await p.fill('#sc', 'baqala-noor'); await p.fill('#sn', 'بقالة النور'); await p.fill('#smn', 'أبو خالد'); await p.fill('#smp', 'Mgr12345pw'); await p.click('#sadd'); await p.waitForTimeout(500);
  st = await store(p); ok(st.docs['shops/baqala-noor'] && st.docs['shops/baqala-noor'].active === true, 'shop doc created'); const nm = Object.entries(st.docs).find(([k, v]) => k.startsWith('shops/baqala-noor/members/'));
  ok(nm && nm[1].role === 'manager' && nm[1].authEmail === E('manager', 'baqala-noor'), 'first manager member created with derived email');
  ok(st.reads.filter(r => r.as === E('owner', 'admin')).every(r => !/\/(products|sales|costHistory|saleCosts)/.test(r.p)), 'super admin UI never read any shop business data');
  await p.fill('#sc', 'admin'); await p.fill('#sn', 'x'); await p.fill('#smn', 'x'); await p.fill('#smp', 'Mgr12345pw'); await p.click('#sadd'); ok(!(await store(p)).docs['shops/admin'], 'reserved code "admin" refused');
  ok(p.errs.length === 0, 'no JS errors (super admin): ' + p.errs.join('|'));

  // 7) PERMISSIONS in the UI: immediate effect, gated tabs, credit blocked in the UI, cost/profit hidden unless enabled
  p = await open(); await login(p, 'shopa', 'cas1', 'caspass12');
  const optsOf = () => p.$$eval('#paym option', o => o.map(x => x.value));
  ok(JSON.stringify(await optsOf()) === JSON.stringify(['cash']), 'cash-only cashier: payment selector offers cash only');
  ok(!(await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).some(t => /العملاء|التقارير|الصلاحيات/.test(t)), 'no customers / reports / permissions tabs without permission');
  const pm = (o) => ({ cash: true, credit: false, customersEdit: false, customersView: false, payments: false, profits: false, reports: false, closeAccount: false, ...o });
  const setP = async (o) => { await p.evaluate(x => window.__setDoc('shops/shopa/perms/casA1', x), pm(o)); await p.waitForTimeout(150); };
  await setP({ credit: true });   // "the manager" enables credit; the cashier does NOT log out
  ok(JSON.stringify(await optsOf()) === JSON.stringify(['cash', 'credit']), 'enabling credit shows it immediately, without logout');
  ok((await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('العملاء'), 'customers tab appears with the credit permission');
  await p.selectOption('#paym', 'credit'); await p.click('.prod >> text=رز');
  ok(await p.$eval('#pay', e => e.disabled), 'credit sale without a customer: pay button disabled');
  ok(!(await p.$$eval('#custsel option', o => o.map(x => x.textContent))).includes('ممنوع'), 'customers with credit disabled are not offered');
  await p.selectOption('#custsel', 'k1'); await p.click('#pay'); await p.waitForTimeout(300);
  st = await store(p); const cs = Object.entries(st.docs).filter(([k, v]) => k.startsWith('shops/shopa/sales/') && v.pay === 'credit');
  ok(cs.length === 1 && cs[0][1].cid === 'k1' && cs[0][1].total === 10, 'credit sale doc: pay=credit, cid, total');
  const csid = cs[0][0].split('/').pop(); const led = st.docs['shops/shopa/ledger/c_' + csid];
  ok(led && led.type === 'credit' && led.amount === 10 && led.cid === 'k1' && led.ref === csid, 'ledger entry written with the sale');
  ok(st.docs['shops/shopa/customerAccounts/k1'].balance === 30 && st.docs['shops/shopa/customerAccounts/k1'].lastEntry === 'c_' + csid, 'customer debt 20 -> 30 with lastEntry marker');
  ok(st.docs['shops/shopa/products/p1'].qty === 4 && st.docs['shops/shopa/products/p1'].lastSale === csid, 'stock deducted immediately on a credit sale (5 -> 4)');
  // the manager disables credit -> blocked in the UI at once, nothing written even if the UI is forced
  await setP({ credit: false });
  ok(JSON.stringify(await optsOf()) === JSON.stringify(['cash']), 'disabling credit removes it immediately');
  await p.click('.prod >> text=رز'); await p.evaluate(() => { payMode = 'credit'; payCid = 'k1'; }); const nW = (await store(p)).docs; const wBefore = await p.evaluate(() => window.__store.writes.length);
  await p.evaluate(() => { $('pay').disabled = false; }); await p.click('#pay'); await p.waitForTimeout(200);
  ok((await p.$eval('#toast', e => e.textContent)).includes('ليست لديك صلاحية') && (await p.evaluate(() => window.__store.writes.length)) === wBefore, 'forcing a credit sale after revocation is blocked by the UI and writes nothing');
  ok(!(await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('العملاء'), 'customers tab disappears after revocation');
  await p.click('#clr');
  // reports permission without profits: totals visible, cost/profit hidden and never read
  await setP({ reports: true });
  ok((await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('التقارير'), 'reports tab appears with the reports permission');
  await p.click('#tabsbar button >> text=التقارير'); await p.waitForTimeout(250);
  ok(await p.$eval('#rep', e => e.classList.contains('nopf')) && await p.$$eval('#rep .pf', els => els.every(e => getComputedStyle(e).display === 'none')), 'reports without profits: cost & profit elements are hidden');
  ok((await store(p)).reads.filter(r => r.as === E('cas1', 'shopa')).every(r => !/costHistory|saleCosts/.test(r.p)), 'cashier without profits never read costHistory/saleCosts');
  await setP({ reports: true, profits: true }); await p.waitForTimeout(150);
  ok(!(await p.$eval('#rep', e => e.classList.contains('nopf'))), 'enabling profits reveals cost/profit immediately');
  ok(p.errs.length === 0, 'no JS errors (cashier permissions): ' + p.errs.join('|'));

  // 8) manager: permissions page (one permission per change, with audit), customers page, payments
  await p.click('#out'); await login(p, 'shopa', 'mgra', 'mgrpass12');
  ok((await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('الصلاحيات'), 'manager has the permissions tab');
  await p.click('#tabsbar button >> text=الصلاحيات'); await p.waitForTimeout(250);
  ok((await p.$$('#plist .inv-card')).length >= 2 && (await p.$$('#plist input[data-k]')).length % 10 === 0, 'permissions page lists each cashier with 10 independent switches');
  const card = p.locator('#plist .inv-card', { hasText: 'cas1' });
  await card.locator('input[data-k="credit"]').check(); await p.waitForTimeout(250);
  st = await store(p); ok(st.docs['shops/shopa/perms/casA1'].credit === true && st.docs['shops/shopa/perms/casNew'].credit === false, 'toggle changes ONLY that cashier / that permission');
  const pa = Object.values(st.docs).find(v => v.kind === 'perm-change');
  ok(pa && pa.target === 'casA1' && pa.detail.perm === 'credit' && pa.detail.from === false && pa.detail.to === true && pa.by === 'MGRA', 'audit: manager, cashier, permission, old/new value');
  ok(st.docs['shops/shopa/perms/casA1'].lastAudit && st.docs['shops/shopa/audit/' + st.docs['shops/shopa/perms/casA1'].lastAudit].kind === 'perm-change', 'perms doc points at its audit entry (rule contract)');
  // new cashier gets a least-privilege perms doc
  await p.click('#tabsbar button >> text=الحسابات'); await p.fill('#anm', 'علي'); await p.fill('#aun', 'ali2'); await p.fill('#apw', 'Temp12345'); await p.click('#aadd'); await p.waitForTimeout(400);
  const nid = (await store(p)).docs; const nuid = Object.keys(nid).find(k => k.startsWith('shops/shopa/members/') && nid[k].username === 'ali2');
  const np2 = nuid && nid['shops/shopa/perms/' + nuid.split('/').pop()];
  ok(np2 && np2.cash === true && ['credit', 'customersEdit', 'customersView', 'payments', 'profits', 'reports', 'closeAccount'].every(k => np2[k] === false), 'new cashier is created with only the cash permission');
  // customers + partial payment
  await p.click('#tabsbar button >> text=العملاء'); await p.waitForTimeout(250);
  await p.fill('#cnm', 'عميل جديد'); await p.click('#cadd'); await p.waitForTimeout(300);
  st = await store(p); const nc = Object.entries(st.docs).find(([k, v]) => k.startsWith('shops/shopa/customers/') && v.name === 'عميل جديد');
  ok(nc && nc[1].creditEnabled === false && st.docs['shops/shopa/customerAccounts/' + nc[0].split('/').pop()].balance === 0, 'new customer: credit disabled by default, zero balance');
  await p.evaluate(() => { window.__payAmt = '5'; }); await p.locator('#clist .inv-card', { hasText: 'أبو سعد' }).locator('button', { hasText: 'تسجيل دفعة' }).click(); await p.waitForTimeout(300);
  st = await store(p); const pay = Object.entries(st.docs).find(([k]) => k.startsWith('shops/shopa/payments/'));
  ok(pay && pay[1].amount === 5 && pay[1].cid === 'k1' && st.docs['shops/shopa/customerAccounts/k1'].balance === 25 && st.docs['shops/shopa/ledger/p_' + pay[0].split('/').pop()].type === 'payment', 'partial payment: payment doc + ledger + balance 30 -> 25');
  await p.evaluate(() => { window.__manual = true; });
  await p.locator('#clist .inv-card', { hasText: 'أبو سعد' }).locator('button', { hasText: 'تسجيل دفعة' }).click(); await p.waitForTimeout(400);
  ok(await p.$eval('.dlg', e => !!e.querySelector('.dlg-chip')), 'payment dialog is a custom modal with a "full payment" shortcut (no native prompt)');
  if (process.env.SHOT_DIR) await p.screenshot({ path: process.env.SHOT_DIR + '/dlg-pay.png' });
  await p.fill('.dlg input', '999'); await p.click('.dlg-ok'); await p.waitForTimeout(150);
  ok((await p.textContent('.dlg-e')).includes('لا يتجاوز الدين') && (await store(p)).docs['shops/shopa/customerAccounts/k1'].balance === 25, 'overpayment refused INSIDE the dialog (dialog stays open, nothing written)');
  await p.click('.dlg-chip'); ok((await p.inputValue('.dlg input')) === '25', 'full-payment chip fills the whole debt'); await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  ok((await p.$$('.dlg-bg')).length === 0 && (await store(p)).docs['shops/shopa/customerAccounts/k1'].balance === 25, 'Escape cancels without writing');
  await p.evaluate(() => { window.__manual = false; });
  ok(p.errs.length === 0, 'no JS errors (manager customers/permissions): ' + p.errs.join('|'));



  // 9) SHIFTS: cash counter moves with the sale, close uses the server counter, history, start a new one
  p = await open(); await login(p, 'shopa', 'cas1', 'caspass12');
  await p.click('.prod >> text=رز'); await p.click('#pay'); await p.waitForTimeout(300);
  st = await store(p); const sale1 = Object.entries(st.docs).find(([k]) => k.startsWith('shops/shopa/sales/'));
  ok(st.docs['shops/shopa/shifts/shift-casA1'].cashSales === 10 && st.docs['shops/shopa/shifts/shift-casA1'].lastSale === sale1[0].split('/').pop(), 'cash sale moves the shift counter in the same write (counter 10, marker = sale id)');
  await p.click('#tabsbar button >> text=الوردية'); await p.waitForTimeout(250);
  ok((await p.textContent('#shiftExpected')).replace(/,/g, '') === '110', 'shift panel: expected cash = opening 100 + counter 10');
  await p.click('#shiftCloseBtn'); await p.waitForTimeout(150);
  ok((await p.$eval('#toast', e => e.textContent)).includes('النقد الفعلي') && (await store(p)).docs['shops/shopa/shifts/shift-casA1'].status === 'open', 'closing without the actual cash is refused');
  await p.fill('#shiftActualCash', '108'); await p.click('#shiftCloseBtn'); await p.waitForTimeout(400);
  st = await store(p); const cl = st.docs['shops/shopa/shifts/shift-casA1'];
  ok(cl.status === 'closed' && cl.expectedCash === 110 && cl.actualCash === 108 && cl.cashSales === 10 && !st.docs['shops/shopa/members/casA1'].activeShiftId, 'close: expected from the stored counter, actual recorded, pointer cleared');
  ok((await p.textContent('#shiftHistory')).includes('عجز') && (await p.textContent('#shiftHistory')).includes('مغلقة'), 'history lists the closed shift with its variance');
  ok(await p.$eval('#shiftStart', e => !e.classList.contains('hide')), 'after closing the "start shift" form is shown');
  await p.click('#tabsbar button >> text=البيع'); await p.click('.prod >> text=رز');
  ok(await p.$eval('#pay', e => e.disabled), 'cannot sell after the shift is closed');
  await p.click('#clr'); await p.click('#tabsbar button >> text=الوردية'); await p.fill('#shiftOpeningCash', '50'); await p.click('#shiftStartBtn'); await p.waitForTimeout(400);
  st = await store(p); const nsh = Object.entries(st.docs).find(([k, v]) => k.startsWith('shops/shopa/shifts/') && v.status === 'open');
  ok(nsh && nsh[1].openingCash === 50 && nsh[1].v === 2 && nsh[1].cashSales === 0 && st.docs['shops/shopa/members/casA1'].activeShiftId === nsh[0].split('/').pop(), 'start: new v2 shift with opening 50, counter 0, pointer set');
  ok((await p.textContent('#shiftHistory')).split('مفتوحة').length >= 2 && (await p.textContent('#shiftHistory')).includes('مغلقة'), 'history shows both the open and the closed shift');
  await p.click('#tabsbar button >> text=البيع'); await p.click('.prod >> text=رز');
  ok(!(await p.$eval('#pay', e => e.disabled)), 'selling works again on the new shift');
  ok(p.errs.length === 0, 'no JS errors (shifts): ' + p.errs.join('|'));

  // 10) P0: cash debt collection enters the shift; credit-sale return cuts the debt; cash refund from a shift; manager force-close
  p = await open(); await login(p, 'shopa', 'cas1', 'caspass12');
  await p.evaluate(x => window.__setDoc('shops/shopa/perms/casA1', x), { cash: true, credit: false, customersEdit: false, customersView: true, payments: true, profits: false, reports: false, closeAccount: false }); await p.waitForTimeout(200);
  await p.click('#tabsbar button >> text=العملاء'); await p.waitForTimeout(300);
  await p.evaluate(() => { window.__payAmt = '5'; }); await p.locator('#clist .inv-card', { hasText: 'أبو سعد' }).locator('button', { hasText: 'تسجيل دفعة' }).click(); await p.waitForTimeout(400);
  st = await store(p); const cpay = Object.entries(st.docs).find(([k]) => k.startsWith('shops/shopa/payments/')); const cpid = cpay && cpay[0].split('/').pop(); const csh = st.docs['shops/shopa/shifts/shift-casA1'];
  ok(cpay && cpay[1].method === 'cash' && cpay[1].shiftId === 'shift-casA1' && csh.cashIn === 5 && csh.lastIn === cpid && st.docs['shops/shopa/customerAccounts/k1'].balance === 15, 'cashier cash collection: payment carries method+shiftId, shift cashIn +5 with marker, debt 20 -> 15');
  await p.click('#tabsbar button >> text=الوردية'); await p.waitForTimeout(250);
  ok((await p.textContent('#shiftExpected')).replace(/,/g, '') === '105' && (await p.textContent('#shiftCashIn')).replace(/,/g, '') === '5', 'shift panel: expected = 100 + 0 sales + 5 collected');
  await p.fill('#shiftActualCash', '105'); await p.click('#shiftCloseBtn'); await p.waitForTimeout(400);
  st = await store(p); ok(st.docs['shops/shopa/shifts/shift-casA1'].expectedCash === 105 && st.docs['shops/shopa/shifts/shift-casA1'].status === 'closed', 'closing counts the collected cash in expectedCash (105)');
  await p.click('#tabsbar button >> text=العملاء').catch(() => { }); await p.evaluate(() => { window.__payAmt = '5'; });
  const wb = await p.evaluate(() => window.__store.writes.length); await p.evaluate(() => payFor({ id: 'k1', name: 'أبو سعد' }, 15)); await p.waitForTimeout(300);
  ok((await p.evaluate(() => window.__store.writes.length)) === wb && (await p.$eval('#toast', e => e.textContent)).includes('ابدأ وردية'), 'cashier without an open shift cannot record a payment (nothing written)');

  // manager: credit sale return cuts the debt (ledger r_<id>), cash refund from the open shift, force-close with audit
  p = await open(); await login(p, 'shopa', 'mgra', 'mgrpass12');
  const now = Date.now(); await p.evaluate(t => window.__setDoc('shops/shopa/sales/cs1', { items: [{ pid: 'p1', n: 'رز', q: 2, p: 10 }], total: 20, pay: 'credit', cid: 'k1', by: 'CAS1', uid: 'casA1', t: firebase.firestore.Timestamp.fromMillis(t), shiftId: 'shift-casA1' }), now);
  await p.click('#tabsbar button >> text=المرتجعات'); await p.waitForTimeout(400);
  await p.click('#rlist .inv-card:has-text("CAS1") button >> nth=0'); await p.waitForTimeout(500);
  st = await store(p); const rk = Object.keys(st.docs).find(k => k.startsWith('shops/shopa/returns/')); const rr = rk && rk.split('/').pop();
  ok(rr && st.docs[rk].debtCredit === 10 && st.docs[rk].cashRefund === 0 && !('shiftId' in st.docs[rk]), 'credit return: debtCredit 10, cashRefund 0, no shift');
  ok(st.docs['shops/shopa/ledger/r_' + rr] && st.docs['shops/shopa/ledger/r_' + rr].type === 'return' && st.docs['shops/shopa/ledger/r_' + rr].amount === 10 && st.docs['shops/shopa/customerAccounts/k1'].balance === 10 && st.docs['shops/shopa/customerAccounts/k1'].lastEntry === 'r_' + rr, 'credit return: settlement ledger entry + debt 20 -> 10 (once)');
  await p.click('#tabsbar button >> text=الورديات'); await p.waitForTimeout(300);
  await p.locator('#shiftHistory .inv-card', { hasText: 'CAS1' }).locator('button', { hasText: 'إغلاق إداري' }).click(); await p.waitForTimeout(500);
  st = await store(p); const fsh = st.docs['shops/shopa/shifts/shift-casA1']; const fa = Object.values(st.docs).find(v => v.kind === 'shift-force-close');
  ok(fsh.status === 'closed' && fsh.forced === true && fsh.closedBy === 'mgrA' && fsh.expectedCash === 100 && fsh.actualCash === 100 && st.docs['shops/shopa/members/casA1'].activeShiftId === null, 'manager force-close: shift closed+forced, pointer cleared');
  ok(fa && fa.target === 'casA1' && fa.detail.shift === 'shift-casA1' && fa.by === 'MGRA' && st.docs['shops/shopa/members/casA1'].lastAudit && st.docs['shops/shopa/audit/' + st.docs['shops/shopa/members/casA1'].lastAudit].kind === 'shift-force-close', 'force-close is written to the audit log and referenced by the member doc');
  ok((await p.textContent('#shiftHistory')).includes('أُغلقت إداريًا'), 'history marks the shift as closed by the manager');
  ok(p.errs.length === 0, 'no JS errors (P0 flows): ' + p.errs.join('|'));

  await br.close(); srv.close(); console.log(fails ? `\n${fails} FAILED` : '\nALL UI SMOKE CHECKS PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
