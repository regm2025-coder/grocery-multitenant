// Accounting add-ons UI tests (manager): exchange rates, cash moves + void, suppliers (purchase/payment/overpay/statement),
// customer opening balance, receipt print/share, low-stock alert + stocktake. Runs on the in-memory fake Firebase
// (the security rules for all of this are tested in the Emulator, section J of tests/rules.test.js).
const { chromium } = require('playwright'); const fs = require('fs'); const path = require('path'); const http = require('http');
const root = path.join(__dirname, '..', '..'); const shim = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const E = (u, s) => `${u}@${s}.pos.invalid`; const T = (ms) => ({ ms });
function seed() {
  return { docs: {
    'admins/root': { x: 1 }, 'shops/shopa': { name: 'بقالة أ', active: true },
    'shops/shopa/members/mgrA': { username: 'mgra', displayName: 'MGRA', role: 'manager', active: true, authEmail: E('mgra', 'shopa'), mustChangePassword: false },
    'shops/shopa/members/casA1': { username: 'cas1', displayName: 'CAS1', role: 'cashier', active: true, authEmail: E('cas1', 'shopa'), mustChangePassword: false },
    'shops/shopa/perms/casA1': { cash: true, credit: false, customersEdit: false, customersView: false, payments: false, profits: false, reports: false, closeAccount: false },
    'shops/shopa/products/p1': { name: 'أرز', code: '111', price: 10, qty: 50, active: true, updatedAt: T(1) },
    'shops/shopa/products/p2': { name: 'سكر', code: '222', price: 4, qty: 3, active: true, updatedAt: T(2) },
    'shops/shopa/costHistory/h_p1': { pid: 'p1', cost: 7, lastAudit: 'h', by: 'MGRA', uid: 'mgrA', t: T(1) },
    'shops/shopa/customers/k1': { name: 'أبو سعد', phone: '771', creditEnabled: true, closed: false },
    'shops/shopa/customerAccounts/k1': { balance: 50, lastEntry: 'seed' },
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
  const sub = async (p, t) => { await p.evaluate(l => [...document.querySelectorAll('#fsub button')].find(b => b.textContent === l).click(), t); await p.waitForTimeout(500); };
  const docs = p => p.evaluate(() => window.__store.docs);
  const byPrefix = (d, pre) => Object.entries(d).filter(([k]) => k.startsWith(pre));
  const dlg = async (p, vals) => {
    await p.waitForSelector('.dlg-bg.show');
    await p.evaluate(v => { const els = [...document.querySelector('.dlg-bg').querySelectorAll('.dlg-f input,.dlg-f select')]; v.forEach((x, i) => { if (x != null) els[i].value = x; }); }, vals);
    await p.click('.dlg-bg .dlg-ok'); await p.waitForTimeout(600);
  };
  const clickBtn = async (p, scope, label) => { await p.evaluate(([s, l]) => { const b = [...document.querySelectorAll(s + ' button')].find(x => x.textContent.trim() === l); if (!b) throw new Error('no button ' + l); b.click(); }, [scope, label]); await p.waitForTimeout(400); };
  const txt = (p, s) => p.textContent(s).then(x => x.replace(/,/g, ''));

  // cashier never sees the accounting tab
  let p = await open(); await login(p, 'cas1', 'caspass12');
  ok(!(await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('المحاسبة'), 'cashier has no accounting tab');
  ok(await p.$eval('#lowbox', e => e.classList.contains('hide')), 'cashier: low-stock box hidden (inventory is manager-only)');

  p = await open(); await login(p, 'mgra', 'mgrpass12');
  ok((await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('المحاسبة'), 'manager sees the accounting tab');
  await goTab(p, 'المحاسبة');

  // ===== exchange rates =====
  await sub(p, 'أسعار الصرف'); await p.fill('#fxsar', '140'); await p.fill('#fxusd', '535.5'); await p.click('#fxsave'); await p.waitForTimeout(500);
  let d = await docs(p); const rates = byPrefix(d, 'shops/shopa/rates/').map(x => x[1]);
  ok(rates.length === 2 && rates.some(r => r.cur === 'SAR' && r.rate === 140) && rates.some(r => r.cur === 'USD' && r.rate === 535.5), 'two rate docs saved with by/uid');
  ok(await p.$$eval('#fxlist .inv-card', e => e.length) === 2, 'rate history listed');

  // ===== cash moves =====
  await sub(p, 'الصندوق والمصروفات'); await p.click('#fcaddE'); await dlg(p, [500, 'YER', null, 'كهرباء', 'فاتورة']);
  d = await docs(p); let cm = byPrefix(d, 'shops/shopa/cashMoves/');
  ok(cm.length === 1 && cm[0][1].kind === 'expense' && cm[0][1].yer === 500 && cm[0][1].rate === 1 && cm[0][1].cat === 'كهرباء' && cm[0][1].uid === 'mgrA', 'expense saved (500 YER, rate 1, by manager)');
  ok((await txt(p, '#fcexp')) === '500' && (await txt(p, '#fcnet')) === '-500', 'totals: expenses 500, net -500');
  await p.click('#fcaddW'); await dlg(p, [10, 'SAR', null, null]);
  d = await docs(p); const w = byPrefix(d, 'shops/shopa/cashMoves/').map(x => x[1]).find(x => x.kind === 'withdraw');
  ok(w && w.cur === 'SAR' && w.rate === 140 && w.yer === 1400, 'SAR withdrawal uses the saved rate (10 x 140 = 1400) and stores the rate snapshot');
  await p.click('#fcaddD'); await dlg(p, [2000, 'YER', null, null]);
  ok((await txt(p, '#fcnet')) === '100' && (await txt(p, '#fcdep')) === '2000', 'net = 2000 - 1400 - 500 = 100');
  await p.click('#fcaddE'); await dlg(p, [20, 'EUR', null, 'x', '']);   // unknown currency option value is ignored by <select>; stays default
  d = await docs(p); ok(!byPrefix(d, 'shops/shopa/cashMoves/').some(([, v]) => v.cur === 'EUR'), 'no unknown currency can be saved');
  // void the 500 expense
  const expId = byPrefix(d, 'shops/shopa/cashMoves/').find(([, v]) => v.kind === 'expense' && v.cat === 'كهرباء')[0].split('/').pop();
  await p.evaluate(() => { const c = [...document.querySelectorAll('#fclist .inv-card')].find(x => x.textContent.includes('كهرباء')); [...c.querySelectorAll('button')].find(b => b.textContent === 'إلغاء القيد').click(); });
  await dlg(p, []); d = await docs(p);
  const v = d['shops/shopa/cashMoves/v_' + expId];
  ok(v && v.kind === 'void' && v.ref === expId && v.yer === 500 && !!d['shops/shopa/cashMoves/' + expId], 'void entry v_<id> mirrors the original; the original is kept');
  ok((await txt(p, '#fcexp')) === '0', 'voided expense is excluded from totals');
  ok((await p.$eval('#fclist', e => e.textContent)).includes('(ملغى)'), 'voided entry is marked');

  // ===== suppliers =====
  await sub(p, 'الموردون'); await p.click('#fsadd'); await dlg(p, ['مورد الجملة', '777']);
  d = await docs(p); const sid = byPrefix(d, 'shops/shopa/suppliers/')[0][0].split('/').pop();
  ok(byPrefix(d, 'shops/shopa/suppliers/').length === 1 && d['shops/shopa/supplierAccounts/' + sid].balance === 0, 'supplier + zero account created');
  const supBtn = (l) => p.evaluate(l => [...document.querySelectorAll('#fslist .inv-card button')].find(b => b.textContent === l).click(), l);
  await supBtn('مشتريات'); await dlg(p, [1000, 'YER', null, 'INV-7', '']);
  ok(d && (await docs(p))['shops/shopa/supplierAccounts/' + sid].balance === 1000, 'purchase 1000 -> balance 1000');
  await supBtn('مشتريات'); await dlg(p, [10, 'SAR', null, '', '']);
  ok((await docs(p))['shops/shopa/supplierAccounts/' + sid].balance === 2400, 'SAR purchase 10 @140 -> balance 2400');
  await supBtn('سداد'); await dlg(p, [400, 'YER', null, '']);
  ok((await docs(p))['shops/shopa/supplierAccounts/' + sid].balance === 2000, 'payment 400 -> balance 2000');
  await supBtn('سداد'); await dlg(p, [99999, 'YER', null, '']);
  d = await docs(p); ok(d['shops/shopa/supplierAccounts/' + sid].balance === 2000 && byPrefix(d, 'shops/shopa/supplierLedger/').length === 3, 'overpayment refused: balance and ledger unchanged');
  ok((await txt(p, '#fsdebt')) === '2000', 'total owed shown');
  await supBtn('كشف الحساب'); ok(await p.$$eval('#fsledl .inv-card', e => e.length) === 3, 'statement lists 3 entries');
  const led = byPrefix(d, 'shops/shopa/supplierLedger/').map(x => x[1]);
  ok(led.every(x => x.uid === 'mgrA' && x.by === 'MGRA') && led.some(x => x.inv === 'INV-7') && led.some(x => x.cur === 'SAR' && x.rate === 140 && x.yer === 1400), 'ledger entries carry identity, invoice no. and the rate snapshot');
  await supBtn('إيقاف').catch(() => {});

  // ===== summary =====
  await sub(p, 'ملخص');
  ok((await txt(p, '#fmsd')) === '2000' && (await txt(p, '#fmcd')) === '50', 'summary: owed to suppliers 2000, customer debts 50');
  ok((await txt(p, '#fmvc')) === '350' && (await txt(p, '#fmvp')) === '512', 'summary: stock value at cost 350 (50x7) and at price 512 (500+12)');

  // ===== customer opening balance =====
  await goTab(p, 'العملاء');
  const openBtn = () => p.evaluate(() => { const c = [...document.querySelectorAll('#clist .inv-card')].find(x => x.textContent.includes('أبو سعد')); [...c.querySelectorAll('button')].find(b => b.textContent === 'رصيد افتتاحي').click(); });
  await openBtn(); await dlg(p, [75]); d = await docs(p);
  ok(d['shops/shopa/customerAccounts/k1'].balance === 125 && d['shops/shopa/ledger/o_k1'] && d['shops/shopa/ledger/o_k1'].type === 'opening' && d['shops/shopa/ledger/o_k1'].amount === 75, 'opening balance 75 added once (50 -> 125) with ledger entry o_k1');
  await openBtn(); await p.waitForTimeout(400);
  ok(!(await p.$('.dlg-bg')) && (await docs(p))['shops/shopa/customerAccounts/k1'].balance === 125, 'second opening balance is refused (no dialog, balance unchanged)');

  // ===== receipt =====
  await goTab(p, 'البيع'); await p.evaluate(() => [...document.querySelectorAll('.prod')].find(x => x.textContent.includes('أرز')).click()); await p.waitForTimeout(200);
  await p.evaluate(() => [...document.querySelectorAll('.prod')].find(x => x.textContent.includes('أرز')).click()); await p.waitForTimeout(200);
  ok(await p.$eval('#lastinv', e => e.classList.contains('hide')), 'no "last invoice" button before a sale');
  await p.click('#pay'); await p.waitForTimeout(900);
  ok(!(await p.$eval('#lastinv', e => e.classList.contains('hide'))), '"last invoice" button appears after a sale');
  await p.evaluate(() => { HTMLIFrameElement.prototype.__p = 1; }); await p.click('#lastinv'); await dlg(p, ['print']);
  const html = await p.evaluate(() => { const f = document.querySelector('iframe[srcdoc]'); return f ? f.srcdoc : ''; });
  ok(html.includes('بقالة أ') && html.includes('أرز') && html.includes('20') && /فاتورة رقم/.test(html), 'printable receipt has shop name, items, total and invoice number');
  ok(!/تكلفة|ربح|cost|profit/i.test(html), 'receipt contains no cost or profit');
  const shared = await p.evaluate(async () => { let t = ''; navigator.share = async x => { t = x.text; }; document.querySelector('#lastinv').click(); await new Promise(r => setTimeout(r, 400)); const bg = document.querySelector('.dlg-bg'); bg.querySelector('select').value = 'share'; bg.querySelector('.dlg-ok').click(); await new Promise(r => setTimeout(r, 600)); return t; });
  ok(/الإجمالي: 20/.test(shared) && shared.includes('أرز'), 'share sends the receipt text');

  // ===== low stock + stocktake =====
  await goTab(p, 'المخزون');
  ok(!(await p.$eval('#lowbox', e => e.classList.contains('hide'))) && (await p.textContent('#lowbox')).includes('سكر'), 'low-stock alert lists the item at or under the limit (sugar, qty 3)');
  await p.fill('#lowlim', '2'); await p.dispatchEvent('#lowlim', 'change'); ok(await p.$eval('#lowbox', e => e.classList.contains('hide')), 'changing the limit to 2 hides the alert');
  await p.click('#stkgo'); await p.waitForTimeout(300);
  await p.evaluate(() => { const r = [...document.querySelectorAll('#stkb tr')].find(x => x.children[0].textContent === 'سكر'); const i = r.querySelector('input'); i.value = '10'; i.dispatchEvent(new Event('input')); });
  ok((await p.evaluate(() => [...document.querySelectorAll('#stkb tr')].find(x => x.children[0].textContent === 'سكر').children[3].textContent)) === '+7', 'stocktake shows the difference (+7)');
  await p.click('#stkapply'); await dlg(p, []); d = await docs(p);
  const au = byPrefix(d, 'shops/shopa/audit/').map(x => x[1]).find(x => x.kind === 'stock-adjust' && x.target === 'p2');
  const mv = byPrefix(d, 'shops/shopa/stockMoves/').map(x => x[1]).find(x => x.pid === 'p2' && x.reason === 'correction');
  ok(d['shops/shopa/products/p2'].qty === 10 && au && au.detail.from === 3 && au.detail.to === 10 && mv && mv.delta === 7, 'stocktake applied: qty 10 + audit (3->10) + stock movement (+7, correction)');
  ok(d['shops/shopa/products/p1'].qty === 48, 'uncounted items untouched (rice 50 minus the 2 sold)');

  ok(p.errs.length === 0, 'no page errors' + (p.errs.length ? ': ' + p.errs.join(' | ') : ''));
  await br.close(); srv.close(); console.log(fails ? fails + ' FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();
