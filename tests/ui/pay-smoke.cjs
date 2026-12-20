// Payment methods / discount / partial payment / invoice void UI tests (cashier with and without the new permissions, manager reports, pro-rata return, void).
// Fake Firebase (rules: Emulator section L).
const { chromium } = require('playwright'); const fs = require('fs'); const path = require('path'); const http = require('http');
const root = path.join(__dirname, '..', '..'); const shim = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const E = (u, s) => `${u}@${s}.pos.invalid`; const T = (ms) => ({ ms });
function seed() {
  return { docs: {
    'admins/root': { x: 1 }, 'shops/shopa': { name: 'بقالة أ', active: true },
    'shops/shopa/members/mgrA': { username: 'mgra', displayName: 'MGRA', role: 'manager', active: true, authEmail: E('mgra', 'shopa'), mustChangePassword: false },
    'shops/shopa/members/casA1': { username: 'cas1', displayName: 'CAS1', role: 'cashier', active: true, authEmail: E('cas1', 'shopa'), mustChangePassword: false, activeShiftId: 'sh1' },
    'shops/shopa/members/casA2': { username: 'cas2', displayName: 'CAS2', role: 'cashier', active: true, authEmail: E('cas2', 'shopa'), mustChangePassword: false, activeShiftId: 'sh2' },
    'shops/shopa/perms/casA1': { cash: true, credit: true, customersEdit: false, customersView: false, payments: true, profits: false, reports: false, closeAccount: false, discount: true, noncash: true },
    'shops/shopa/perms/casA2': { cash: true, credit: false, customersEdit: false, customersView: false, payments: false, profits: false, reports: false, closeAccount: false },
    'shops/shopa/shifts/sh1': { uid: 'casA1', by: 'CAS1', openingCash: 100, cashSales: 0, cashIn: 0, cashRefunds: 0, status: 'open', openedAt: T(Date.now() - 1000), v: 2 },
    'shops/shopa/shifts/sh2': { uid: 'casA2', by: 'CAS2', openingCash: 0, cashSales: 0, status: 'open', openedAt: T(Date.now() - 1000), v: 2 },
    'shops/shopa/products/p1': { name: 'أرز', code: '111', price: 10, qty: 100, active: true, updatedAt: T(1) },
    'shops/shopa/products/p2': { name: 'سكر', code: '222', price: 5, qty: 100, active: true, updatedAt: T(2) },
    'shops/shopa/customers/k1': { name: 'سالم', creditEnabled: true, closed: false, createdAt: T(1), updatedAt: T(1) },
    'shops/shopa/customerAccounts/k1': { balance: 0 },
  }, users: { [E('mgra', 'shopa')]: { uid: 'mgrA', pass: 'mgrpass12' }, [E('cas1', 'shopa')]: { uid: 'casA1', pass: 'caspass12' }, [E('cas2', 'shopa')]: { uid: 'casA2', pass: 'caspass12' } } };
}
(async () => {
  const srv = http.createServer((q, r) => { const f = path.join(root, q.url === '/' ? 'index.html' : q.url.split('?')[0]); fs.readFile(f, (e, d) => { if (e) { r.statusCode = 404; r.end(); } else { r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : 'text/javascript'); r.end(d); } }); }).listen(0, '127.0.0.1');
  await new Promise(r => srv.on('listening', r)); const base = 'http://127.0.0.1:' + srv.address().port; const br = await chromium.launch();
  async function open(over) {
    const ctx = await br.newContext({ viewport: { width: 400, height: 800 } }); const page = await ctx.newPage();
    await page.addInitScript(s => { window.__SEED = s; localStorage.setItem('fb_cfg', JSON.stringify({ apiKey: 'x', projectId: 'demo' })); }, over ? { docs: over, users: seed().users } : seed());
    await page.route(/gstatic\.com/, r => r.fulfill({ contentType: 'text/javascript', body: /app-compat/.test(r.request().url()) ? shim : '' }));
    await page.route(/fonts\.googleapis\.com/, r => r.fulfill({ body: '' }));
    const errs = []; page.on('pageerror', e => errs.push(e.message)); page.errs = errs; await page.goto(base + '/'); return page;
  }
  const login = async (p, u, pw) => { await p.fill('#lshop', 'shopa'); await p.fill('#luser', u); await p.fill('#pw', pw); await p.click('#lg'); await p.waitForTimeout(500); };
  const goTab = async (p, t) => { await p.evaluate(l => [...document.querySelectorAll('#tabsbar button')].find(b => b.textContent === l).click(), t); await p.waitForTimeout(500); };
  const docs = p => p.evaluate(() => window.__store.docs);
  const dlg = async (p, vals) => {
    await p.waitForSelector('.dlg-bg.show');
    await p.evaluate(v => { const els = [...document.querySelector('.dlg-bg').querySelectorAll('.dlg-f input,.dlg-f select')]; v.forEach((x, i) => { if (x != null) els[i].value = x; }); }, vals);
    await p.click('.dlg-bg .dlg-ok'); await p.waitForTimeout(600);
    if (await p.$('.dlg-bg .dlg-e:not(:empty)')) { await p.click('.dlg-bg .dlg-no'); await p.waitForTimeout(400); }   // invalid input keeps the dialog open: cancel it
  };
  const rowBtn = (p, name, label) => p.evaluate(([n, l]) => { const r = [...document.querySelectorAll('#ib tr')].find(x => x.children[0].textContent === n); [...r.querySelectorAll('button')].find(b => b.textContent === l).click(); }, [name, label]);
  const shot = async (p, n) => { if (process.env.SHOT_DIR) await p.screenshot({ path: path.join(process.env.SHOT_DIR, n + '.png'), fullPage: true }); };
  const toast = p => p.textContent('#toast');
  const byPrefix = (d, pre) => Object.entries(d).filter(([k]) => k.startsWith(pre));


  const addP = (p, n) => p.evaluate(n => { const x = [...document.querySelectorAll('.prod')].find(x => x.textContent.includes(n)); x.click(); }, n);
  const setPay = async (p, m) => { await p.selectOption('#paym', m); await p.waitForTimeout(150); };
  const vis = (p, id) => p.evaluate(id => !document.getElementById(id).classList.contains('hide'), id);
  const sales = d => byPrefix(d, 'shops/shopa/sales/').map(x => x[1]);

  // ================= cashier with all new permissions =================
  let c = await open(); await login(c, 'cas1', 'caspass12'); await goTab(c, 'البيع');
  const modes = await c.$$eval('#paym option', o => o.map(x => x.value));
  ok(JSON.stringify(modes) === JSON.stringify(['cash', 'card', 'transfer', 'credit']), 'permitted cashier sees cash/card/transfer/credit');
  ok(await vis(c, 'discrow'), 'discount field visible with the discount permission');
  // card needs a reference
  await addP(c, 'أرز'); await addP(c, 'أرز'); await addP(c, 'سكر');   // 25
  await setPay(c, 'card'); ok(await vis(c, 'refrow'), 'reference field shown for card');
  await c.click('#pay'); await c.waitForTimeout(500); let d = await docs(c);
  ok(sales(d).length === 0 && /رقم المرجع/.test(await toast(c)), 'card sale without a reference is refused on the device');
  await c.fill('#payref', 'POS-7781'); await c.click('#pay'); await c.waitForTimeout(900); d = await docs(c);
  let s1 = sales(d)[0];
  ok(s1 && s1.pay === 'card' && s1.payRef === 'POS-7781' && s1.total === 25 && !('cid' in s1), 'card sale stored with its reference');
  ok(d['shops/shopa/shifts/sh1'].cashSales === 0, 'card sale adds nothing to expected drawer cash');
  ok(d['shops/shopa/products/p1'].qty === 98, 'stock decreased for the card sale');
  // transfer + discount
  await addP(c, 'أرز'); await addP(c, 'أرز'); await addP(c, 'سكر');   // 25
  await setPay(c, 'transfer'); await c.fill('#payref', 'TRX-1'); await c.fill('#disc', '5'); await c.waitForTimeout(150);
  ok(/الإجمالي بعد الخصم: 20/.test(await c.textContent('#discl')), 'discount hint shows total after discount (20)');
  await c.click('#pay'); await c.waitForTimeout(900); d = await docs(c);
  let s2 = sales(d).find(x => x.pay === 'transfer');
  ok(s2 && s2.total === 20 && s2.disc === 5 && s2.payRef === 'TRX-1', 'transfer sale: total 20, discount 5, reference stored');
  // percent discount on cash
  await addP(c, 'أرز'); await setPay(c, 'cash'); await c.fill('#disc', '10'); await c.selectOption('#discu', 'p'); await c.waitForTimeout(150);
  ok(/الإجمالي بعد الخصم: 9/.test(await c.textContent('#discl')), '10% of 10 = 1 -> 9');
  await c.click('#pay'); await c.waitForTimeout(900); d = await docs(c);
  let s3 = sales(d).find(x => x.pay === 'cash');
  ok(s3 && s3.total === 9 && s3.disc === 1 && d['shops/shopa/shifts/sh1'].cashSales === 9, 'cash sale with 10% discount: total 9, drawer +9');
  // invalid discounts block the button
  await addP(c, 'أرز'); await c.fill('#disc', '10'); await c.selectOption('#discu', 'a'); await c.waitForTimeout(150);
  ok(await c.evaluate(() => document.getElementById('pay').disabled) && /أقل من مجموع/.test(await c.textContent('#discl')), 'discount equal to the subtotal blocks the sale');
  await c.fill('#disc', '-3'); await c.waitForTimeout(150); ok(await c.evaluate(() => document.getElementById('pay').disabled), 'negative discount blocks the sale');
  await c.fill('#disc', ''); await c.waitForTimeout(100); await c.click('#clr'); await c.waitForTimeout(100);
  // ---- credit + partial payment ----
  await addP(c, 'أرز'); await addP(c, 'أرز'); await addP(c, 'سكر');   // 25
  await setPay(c, 'credit'); await c.selectOption('#custsel', 'k1'); await c.waitForTimeout(100);
  ok(await vis(c, 'paidrow'), 'partial-payment field shown for a credit sale with the payments permission');
  await c.fill('#paidnow', '30'); await c.waitForTimeout(100);
  ok(await c.evaluate(() => document.getElementById('pay').disabled), 'paid more than the invoice total blocks the sale');
  await c.fill('#paidnow', '10'); await c.fill('#disc', '5'); await c.waitForTimeout(150);
  ok(/المتبقي دينًا: 10/.test(await c.textContent('#discl')), 'hint: total 20, paid 10, debt 10');
  await c.click('#pay'); await c.waitForTimeout(1500); d = await docs(c);
  let s4 = sales(d).find(x => x.pay === 'credit');
  const pays = byPrefix(d, 'shops/shopa/payments/').map(x => x[1]);
  ok(s4 && s4.total === 20 && s4.disc === 5 && s4.cid === 'k1', 'credit sale for the discounted total 20');
  ok(pays.length === 1 && pays[0].amount === 10 && pays[0].method === 'cash' && pays[0].shiftId === 'sh1', 'partial payment recorded as a cash payment on the shift');
  ok(d['shops/shopa/customerAccounts/k1'].balance === 10, 'customer debt = 20 - 10 = 10');
  ok(d['shops/shopa/shifts/sh1'].cashIn === 10, 'partial payment counted as cash-in on the shift');
  // partial payment is NOT sent when its invoice is refused
  await addP(c, 'أرز'); await setPay(c, 'credit'); await c.selectOption('#custsel', 'k1'); await c.fill('#paidnow', '4'); await c.waitForTimeout(100);
  await c.evaluate(() => { window.__store.failNextCommit = true; }); await c.click('#pay'); await c.waitForTimeout(1500); d = await docs(c);
  ok(byPrefix(d, 'shops/shopa/payments/').length === 1 && d['shops/shopa/customerAccounts/k1'].balance === 10, 'a refused credit sale takes its partial payment with it (nothing sent, debt unchanged)');
  ok((await c.evaluate(() => JSON.parse(localStorage.getItem('pendpay_shopa_casA1') || '[]').length)) === 0, 'the linked payment was dropped from the local queue');
  // receipt carries method, discount, reference
  const rt = await c.evaluate(() => receiptText({ id: 'abcd1234', at: 1, by: 'X', items: [{ n: 'أرز', q: 2, p: 10 }], total: 15, disc: 5, pay: 'transfer', payRef: 'TRX-9' }));
  ok(/الخصم: 5/.test(rt) && /تحويل بنكي/.test(rt) && /مرجع: TRX-9/.test(rt), 'receipt text shows discount, method and reference');
  ok(c.errs.length === 0, 'no page errors (cashier)' + (c.errs.length ? ': ' + c.errs.join(' | ') : ''));

  // ================= cashier without the new permissions =================
  const c2 = await open(); await login(c2, 'cas2', 'caspass12'); await goTab(c2, 'البيع');
  ok(JSON.stringify(await c2.$$eval('#paym option', o => o.map(x => x.value))) === '["cash"]' && !(await vis(c2, 'discrow')) && !(await vis(c2, 'refrow')) && !(await vis(c2, 'paidrow')), 'cashier without the permissions sees only cash: no card/transfer, no discount, no partial payment');
  await c2.evaluate(() => { document.getElementById('disc').value = '3'; });
  await addP(c2, 'أرز'); await c2.waitForTimeout(150);
  await c2.click('#pay'); await c2.waitForTimeout(900); d = await docs(c2);
  const s5 = sales(d).find(x => x.uid === 'casA2');
  ok(s5 && s5.total === 10 && !('disc' in s5), 'a hidden discount value is ignored: no discount without the permission');

  // ================= manager: reports, return pro-rata, void invoice =================
  const snapDocs = await docs(c); const m = await open(snapDocs); await login(m, 'mgra', 'mgrpass12'); await goTab(m, 'التقارير'); await m.waitForTimeout(600);
  const rp = await m.textContent('#rpay');
  ok(/بطاقة: 25/.test(rp) && /تحويل بنكي: 20/.test(rp) && /الخصومات: 11/.test(rp), 'report: totals per payment method and total discounts (' + rp + ')');
  const tot = await m.textContent('#rt');
  ok(tot === '74', 'report sales total uses discounted revenue (' + tot + ')');
  await goTab(m, 'المرتجعات'); await m.waitForTimeout(600);
  ok((await m.textContent('#rlist')).includes('POS-7781') && (await m.textContent('#rlist')).includes('خصم 5'), 'returns list shows payment method, reference and discount');
  // pro-rata return of the discounted transfer sale (2 x rice @10 + 1 sugar @5, discount 5, paid 20)
  const card = await m.evaluate(() => [...document.querySelectorAll('#rlist .inv-card')].findIndex(c => c.textContent.includes('TRX-1')));
  await m.evaluate(i => [...document.querySelectorAll('#rlist .inv-card')][i].querySelector('.row button').click(), card); await m.waitForSelector('.dlg-bg.show');
  ok(!(await m.evaluate(() => document.querySelector('.dlg-bg').textContent.includes('مصدر النقد'))) , 'non-cash invoice: no cash-drawer source asked');
  await dlg(m, [1, 'عيب']); d = await docs(m);
  let rt1 = byPrefix(d, 'shops/shopa/returns/').map(x => x[1])[0];
  ok(rt1 && rt1.q === 1 && rt1.amount === 8 && rt1.debtCredit === 0 && !('shiftId' in rt1), 'return of 1 rice (10) from a 25-5 invoice refunds 10 x 20/25 = 8 -> check: ' + (rt1 && rt1.amount));
  // void whole invoice (card sale, no discount)
  const card2 = await m.evaluate(() => [...document.querySelectorAll('#rlist .inv-card')].findIndex(c => c.textContent.includes('POS-7781')));
  await m.evaluate(i => [...document.querySelectorAll('#rlist .inv-card')][i].querySelector('button.del').click(), card2); await dlg(m, ['خطأ في الإدخال']); await m.waitForTimeout(800); d = await docs(m);
  const rets = byPrefix(d, 'shops/shopa/returns/').map(x => x[1]).filter(x => /إلغاء فاتورة/.test(x.reason));
  ok(rets.length === 2 && rets.reduce((a, x) => a + x.amount, 0) === 25, 'void: every line returned with reason "إلغاء فاتورة: …" (2 returns, total 25)');
  ok(d['shops/shopa/products/p1'].qty >= 96 && byPrefix(d, 'shops/shopa/audit/').filter(x => x[1].kind === 'return').length >= 3, 'void restored stock and left audit entries');
  await m.evaluate(i => [...document.querySelectorAll('#rlist .inv-card')][i].querySelector('button.del').click(), card2); await m.waitForTimeout(500);
  ok(/بالكامل|ملغاة/.test(await toast(m)), 'voiding again is refused (already fully returned)');
  // void credit invoice: debt reduced
  await goTab(m, 'المرتجعات'); await m.waitForTimeout(500);
  const card3 = await m.evaluate(() => [...document.querySelectorAll('#rlist .inv-card')].findIndex(c => c.textContent.includes('آجل') && c.textContent.includes('خصم 5')));
  await m.evaluate(i => [...document.querySelectorAll('#rlist .inv-card')][i].querySelector('button.del').click(), card3); await dlg(m, ['', 'إلغاء آجل']); await m.waitForTimeout(800); d = await docs(m);
  ok(d['shops/shopa/customerAccounts/k1'].balance === 0, 'voiding the credit invoice (20, 10 already paid) clears the debt: balance 10 -> 0 (cash part paid out)');
  ok(m.errs.length === 0, 'no page errors (manager)' + (m.errs.length ? ': ' + m.errs.join(' | ') : ''));
  await br.close(); srv.close(); console.log(fails ? fails + ' FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();
