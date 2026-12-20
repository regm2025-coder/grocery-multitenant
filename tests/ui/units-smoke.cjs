// Multi-unit UI tests: configure units, validation, selling a carton / scanning a pack barcode, stock in base pieces,
// restock by unit, audit trail, cashier can sell by unit but cannot configure. Fake Firebase (rules: Emulator section K).
const { chromium } = require('playwright'); const fs = require('fs'); const path = require('path'); const http = require('http');
const root = path.join(__dirname, '..', '..'); const shim = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const E = (u, s) => `${u}@${s}.pos.invalid`; const T = (ms) => ({ ms });
function seed() {
  return { docs: {
    'admins/root': { x: 1 }, 'shops/shopa': { name: 'بقالة أ', active: true },
    'shops/shopa/members/mgrA': { username: 'mgra', displayName: 'MGRA', role: 'manager', active: true, authEmail: E('mgra', 'shopa'), mustChangePassword: false },
    'shops/shopa/members/casA1': { username: 'cas1', displayName: 'CAS1', role: 'cashier', active: true, authEmail: E('cas1', 'shopa'), mustChangePassword: false, activeShiftId: 'sh1' },
    'shops/shopa/perms/casA1': { cash: true, credit: false, customersEdit: false, customersView: false, payments: false, profits: false, reports: false, closeAccount: false },
    'shops/shopa/shifts/sh1': { uid: 'casA1', by: 'CAS1', openingCash: 100, cashSales: 0, status: 'open', openedAt: T(Date.now() - 1000), v: 2 },
    'shops/shopa/products/p1': { name: 'أرز', code: '111', price: 10, qty: 50, active: true, updatedAt: T(1) },
    'shops/shopa/products/pw': { name: 'مياه', code: '555', price: 2, qty: 30, active: true, updatedAt: T(2) },
    'shops/shopa/products/pk': { name: 'عصير', code: '700', price: 3, qty: 40, active: true, unit: 'حبة', units: [{ name: 'علبة', f: 6, code: '701' }], updatedAt: T(3) },
    'shops/shopa/costHistory/h_pw': { pid: 'pw', cost: 1, lastAudit: 'h', by: 'MGRA', uid: 'mgrA', t: T(1) },
  }, users: { [E('mgra', 'shopa')]: { uid: 'mgrA', pass: 'mgrpass12' }, [E('cas1', 'shopa')]: { uid: 'casA1', pass: 'caspass12' } } };
}
(async () => {
  const srv = http.createServer((q, r) => { const f = path.join(root, q.url === '/' ? 'index.html' : q.url.split('?')[0]); fs.readFile(f, (e, d) => { if (e) { r.statusCode = 404; r.end(); } else { r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : 'text/javascript'); r.end(d); } }); }).listen(0, '127.0.0.1');
  await new Promise(r => srv.on('listening', r)); const base = 'http://127.0.0.1:' + srv.address().port; const br = await chromium.launch();
  async function open() {
    const ctx = await br.newContext({ viewport: { width: 400, height: 800 } }); const page = await ctx.newPage();
    await page.addInitScript(s => { window.__SEED = s; localStorage.setItem('fb_cfg', JSON.stringify({ apiKey: 'x', projectId: 'demo' })); }, seed());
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

  let p = await open(); await login(p, 'mgra', 'mgrpass12'); await goTab(p, 'المخزون');
  // ---- invalid setups are refused, nothing is written ----
  await rowBtn(p, 'مياه', 'الوحدات'); await dlg(p, ['حبة', 'كرتون', '1', '556', '', '', '']);
  let d = await docs(p); ok(!d['shops/shopa/products/pw'].units && /2 و100000|بين 2/.test(await toast(p)), 'factor 1 refused with a clear message; product unchanged');
  await rowBtn(p, 'مياه', 'الوحدات'); await dlg(p, ['حبة', 'كرتون', '12', '111', '', '', '']);
  d = await docs(p); ok(!d['shops/shopa/products/pw'].units && /الكود مستخدم/.test(await toast(p)), "a pack barcode equal to another product's code is refused");
  await rowBtn(p, 'مياه', 'الوحدات'); await dlg(p, ['حبة', 'كرتون', '12', '556', 'كرتون', '6', '']);
  d = await docs(p); ok(!d['shops/shopa/products/pw'].units && /مكرر/.test(await toast(p)), 'duplicate unit name refused');
  // ---- valid setup ----
  await p.setViewportSize({ width: 360, height: 560 });   // short phone: a 7-field dialog must stay usable
  await rowBtn(p, 'مياه', 'الوحدات'); await p.waitForSelector('.dlg-bg.show'); await p.waitForTimeout(300); await shot(p, 'units-dialog');
  const g = await p.evaluate(() => { const d = document.querySelector('.dlg').getBoundingClientRect(), a = document.querySelector('.dlg-a').getBoundingClientRect(), b = document.querySelector('.dlg-b'); return { top: d.top, bottom: d.bottom, abot: a.bottom, vh: innerHeight, scroll: b.scrollHeight > b.clientHeight }; });
  ok(g.top >= 0 && g.bottom <= g.vh && g.abot <= g.vh && g.scroll, 'tall dialog fits a 360x560 phone: buttons visible, body scrolls (' + JSON.stringify(g) + ')');
  await p.setViewportSize({ width: 400, height: 800 });
  await p.click('.dlg-bg .dlg-no'); await p.waitForTimeout(300);
  await p.waitForSelector('.dlg-bg.show', { state: 'detached' }).catch(() => {}); await p.waitForTimeout(200);
  await rowBtn(p, 'مياه', 'الوحدات'); await p.waitForSelector('.dlg-bg.show'); await p.click('.dlg-bg .dlg-no'); await p.waitForTimeout(300);
  await rowBtn(p, 'مياه', 'الوحدات'); await dlg(p, ['حبة', 'كرتون', '12', '556', '', '', '']);
  d = await docs(p); const pw = d['shops/shopa/products/pw'];
  const au = byPrefix(d, 'shops/shopa/audit/').map(x => x[1]).find(x => x.kind === 'product-edit' && x.target === 'pw' && x.detail.field === 'units');
  ok(pw.unit === 'حبة' && JSON.stringify(pw.units) === JSON.stringify([{ name: 'كرتون', f: 12, code: '556' }]) && pw.qty === 30, 'units saved on the product; quantity untouched (30 pieces)');
  ok(!!au && au.uid === 'mgrA', 'unit change is audited (product-edit, field units)');
  ok((await p.evaluate(() => [...document.querySelectorAll('#ib tr')].find(x => x.children[0].textContent === 'مياه').textContent)).includes('2 كرتون و6 حبة'), 'inventory shows 30 pieces as "2 كرتون و6 حبة"');
  // ---- selling by unit (manager) ----
  await goTab(p, 'البيع');
  ok((await p.evaluate(() => [...document.querySelectorAll('.prod')].find(x => x.textContent.includes('مياه')).textContent)).includes('2 كرتون و6 حبة'), 'product tile shows stock by units');
  await p.evaluate(() => [...document.querySelectorAll('.prod')].find(x => x.textContent.includes('مياه')).click()); await p.waitForTimeout(150);
  await p.evaluate(() => [...document.querySelectorAll('#cart button')].find(b => b.textContent.startsWith('+ كرتون')).click()); await p.waitForTimeout(150);
  ok((await p.textContent('#cart')).includes('1 كرتون و1 حبة') && (await p.textContent('#sum')) === '26', 'cart: 1 piece + 1 carton = 13 pieces = "1 كرتون و1 حبة", total 26 (13 x 2)');
  await p.evaluate(() => handleCode('556')); await p.waitForTimeout(150); await shot(p, 'units-cart');
  ok((await p.textContent('#cart')).includes('2 كرتون و1 حبة') && (await p.textContent('#sum')) === '50', 'scanning the carton barcode adds 12 pieces (25 pieces, 50)');
  await p.evaluate(() => handleCode('556')); await p.waitForTimeout(150);
  ok((await p.textContent('#sum')) === '50' && /المخزون ما يكفي/.test(await toast(p)), 'a 3rd carton (37 > 30 pieces) is refused; cart unchanged');
  await p.click('#pay'); await p.waitForTimeout(900); d = await docs(p);
  const sale = byPrefix(d, 'shops/shopa/sales/').map(x => x[1])[0];
  ok(sale && sale.items[0].q === 25 && sale.items[0].p === 2 && sale.total === 50 && d['shops/shopa/products/pw'].qty === 5, 'sale recorded in base pieces (25 x 2 = 50); stock 30 -> 5');
  ok(Object.values(d).filter(x => x && x.pid === 'pw' && x.reason === 'sale').every(x => x.delta === -25), 'stock movement is -25 pieces');
  // ---- restock by unit ----
  await goTab(p, 'المخزون'); await shot(p, 'units-inventory'); await rowBtn(p, 'مياه', 'توريد بوحدة'); await dlg(p, [3, '2']); d = await docs(p);
  const mv = byPrefix(d, 'shops/shopa/stockMoves/').map(x => x[1]).find(x => x.pid === 'pw' && x.reason === 'restock');
  const ra = byPrefix(d, 'shops/shopa/audit/').map(x => x[1]).find(x => x.kind === 'stock-adjust' && x.target === 'pw');
  ok(d['shops/shopa/products/pw'].qty === 41 && mv && mv.delta === 36 && ra && ra.detail.from === 5 && ra.detail.to === 41 && ra.detail.f === 12 && ra.detail.n === 3, 'restock 3 cartons = +36 pieces (5 -> 41) with movement and audit');
  await rowBtn(p, 'مياه', 'توريد بوحدة'); await dlg(p, [0, '1']); d = await docs(p); ok(d['shops/shopa/products/pw'].qty === 41, 'restock of 0 refused');
  await rowBtn(p, 'مياه', 'توريد بوحدة'); await dlg(p, [2.5, '2']); d = await docs(p); ok(d['shops/shopa/products/pw'].qty === 41, 'fractional count refused');
  ok((await p.evaluate(() => [...document.querySelectorAll('#ib tr')].find(x => x.children[0].textContent === 'مياه').textContent)).includes('3 كرتون و5 حبة'), 'inventory shows 41 pieces as "3 كرتون و5 حبة"');
  ok(await p.evaluate(() => { const r = [...document.querySelectorAll('#ib tr')].find(x => x.children[0].textContent === 'أرز'); return r.querySelectorAll('input')[3].value === '50' && ![...r.querySelectorAll('button')].some(b => b.textContent === 'توريد بوحدة') && !r.textContent.includes('كرتون'); }), 'a product without units is unchanged (qty 50, no unit restock button)');
  // ---- weighted-average cost ----
  const cH = (d, pid) => byPrefix(d, 'shops/shopa/costHistory/').map(x => x[1]).filter(x => x.pid === pid).sort((a, b) => (a.t.ms || 0) - (b.t.ms || 0));
  const icost = n => p.evaluate(n => { const r = [...document.querySelectorAll('#ib tr')].find(x => x.children[0].textContent === n); return r.querySelectorAll('input')[1].value; }, n);
  await p.fill('#pn', 'مياه'); await p.fill('#pc', '3'); await p.fill('#pp', '2'); await p.fill('#pq', '41'); await p.click('#padd'); await p.waitForTimeout(700); d = await docs(p);
  let hist = cH(d, 'pw'), last = hist[hist.length - 1];
  const aa = byPrefix(d, 'shops/shopa/audit/').map(x => x[1]).find(x => x.kind === 'stock-adjust' && x.target === 'pw' && x.detail.avgCost === 2);
  ok(d['shops/shopa/products/pw'].qty === 82 && last.cost === 2 && hist.length === 2, 'restock 41 pieces @3 on 41 pieces @1 -> average cost 2 (new cost entry, qty 82)');
  ok(!!aa && aa.detail.prevCost === 1 && aa.detail.qtyBefore === 41 && aa.detail.cost === 3, 'audit records previous cost, quantity before and incoming cost');
  ok((await icost('مياه')) === '2' && /متوسط التكلفة الجديد 2/.test(await toast(p)), 'inventory shows cost 2 and the toast reports the new average');
  await rowBtn(p, 'مياه', 'توريد بوحدة'); await dlg(p, [2, '2', 36]); d = await docs(p);
  hist = cH(d, 'pw'); last = hist[hist.length - 1];
  ok(d['shops/shopa/products/pw'].qty === 106 && last.cost === 2.2264 && hist.length === 3, 'restock 2 cartons @36 (=3/piece) -> average (82x2+24x3)/106 = 2.2264, qty 106');
  await rowBtn(p, 'مياه', 'توريد بوحدة'); await dlg(p, [1, '2', '']); d = await docs(p);
  ok(d['shops/shopa/products/pw'].qty === 118 && cH(d, 'pw').length === 3, 'restock without a cost keeps the average (no new cost entry)');
  await p.fill('#pn', 'مياه'); await p.fill('#pc', '5'); await p.fill('#pp', '2'); await p.fill('#pq', '0'); await p.click('#padd'); await p.waitForTimeout(700); d = await docs(p);
  hist = cH(d, 'pw'); ok(d['shops/shopa/products/pw'].qty === 118 && hist[hist.length - 1].cost === 5, 'quantity 0 = explicit cost correction (cost 5, stock untouched)');
  // ---- cashier ----
  const p2 = await open(); await login(p2, 'cas1', 'caspass12');
  ok(!(await p2.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('المخزون'), 'cashier has no inventory tab (cannot configure units)');
  await goTab(p2, 'البيع');
  await p2.evaluate(() => [...document.querySelectorAll('.prod')].find(x => x.textContent.includes('عصير')).click()); await p2.waitForTimeout(150);
  await p2.evaluate(() => [...document.querySelectorAll('#cart button')].find(b => b.textContent.startsWith('+ علبة')).click()); await p2.waitForTimeout(150);
  await p2.evaluate(() => handleCode('701')); await p2.waitForTimeout(150);
  ok((await p2.textContent('#sum')) === '39' && (await p2.textContent('#cart')).includes('2 علبة و1 حبة'), 'cashier: 1 + 6 + 6 = 13 pieces, "2 علبة و1 حبة", total 39');
  await p2.click('#pay'); await p2.waitForTimeout(900); d = await docs(p2);
  const cs = byPrefix(d, 'shops/shopa/sales/').map(x => x[1])[0];
  ok(cs && cs.items[0].q === 13 && cs.total === 39 && cs.uid === 'casA1' && d['shops/shopa/products/pk'].qty === 27 && d['shops/shopa/shifts/sh1'].cashSales === 39, 'cashier sale in base pieces (13 x 3 = 39); stock 40 -> 27; shift cash counter 39');
  ok(!/تكلفة|cost/.test(JSON.stringify(cs)), 'no cost data in the cashier sale');
  ok(p2.errs.length === 0, 'no page errors (cashier)' + (p2.errs.length ? ': ' + p2.errs.join(' | ') : ''));
  ok(p.errs.length === 0, 'no page errors (manager)' + (p.errs.length ? ': ' + p.errs.join(' | ') : ''));
  await br.close(); srv.close(); console.log(fails ? fails + ' FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();
