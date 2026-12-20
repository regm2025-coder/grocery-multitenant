// P1 UI tests: pagination + date filters, offline payments queue (no loss / no duplicates), offline start from the local cache,
// backup export (JSON/CSV) and safe restore. Runs on the in-memory fake Firebase (rules are tested separately in the Emulator).
const { chromium } = require('playwright'); const fs = require('fs'); const path = require('path'); const http = require('http'); const crypto = require('crypto');
const root = path.join(__dirname, '..', '..'); const shim = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const E = (u, s) => `${u}@${s}.pos.invalid`; const T = (ms) => ({ ms });
const NOW = Date.now(), DAY = 864e5;
function seed() {
  const docs = {
    'admins/root': { x: 1 }, 'shops/shopa': { name: 'بقالة أ', active: true }, 'shops/shopb': { name: 'بقالة ب', active: true },
    'shops/shopa/members/mgrA': { username: 'mgra', displayName: 'MGRA', role: 'manager', active: true, authEmail: E('mgra', 'shopa'), mustChangePassword: false },
    'shops/shopa/members/casA1': { username: 'cas1', displayName: 'CAS1', role: 'cashier', active: true, authEmail: E('cas1', 'shopa'), mustChangePassword: false, activeShiftId: 'sh1' },
    'shops/shopa/perms/casA1': { cash: true, credit: true, customersEdit: false, customersView: true, payments: true, profits: false, reports: false, closeAccount: false },
    'shops/shopa/products/p1': { name: 'أرز', code: '111', price: 10, qty: 50, active: true, updatedAt: T(1) },
    'shops/shopa/products/p2': { name: '=SUM(A1)', code: '222', price: 4, qty: 20, active: true, updatedAt: T(2) },
    'shops/shopa/costHistory/h_p1': { pid: 'p1', cost: 7, lastAudit: 'h', by: 'MGRA', uid: 'mgrA', t: T(1) },
    'shops/shopa/shifts/sh1': { uid: 'casA1', by: 'CAS1', openingCash: 100, cashSales: 0, status: 'open', openedAt: T(NOW - 1000), v: 2 },
  };
  for (let i = 1; i <= 45; i++) { docs['shops/shopa/customers/k' + i] = { name: i === 1 ? 'أبو سعد' : 'عميل ' + i, phone: '77' + String(1000 + i), creditEnabled: true, closed: false }; docs['shops/shopa/customerAccounts/k' + i] = { balance: i === 1 ? 20 : 0 }; }
  for (let i = 0; i < 45; i++) docs['shops/shopa/sales/s' + i] = { items: [{ pid: 'p1', n: 'أرز', q: 1, p: 10 }], total: 10, pay: 'cash', by: 'CAS1', uid: 'casA1', t: T(NOW - 3600e3 - i * 60e3), shiftId: 'sh1' };
  for (let i = 0; i < 5; i++) docs['shops/shopa/sales/y' + i] = { items: [{ pid: 'p1', n: 'أرز', q: 2, p: 10 }], total: 20, pay: 'cash', by: 'CAS1', uid: 'casA1', t: T(NOW - DAY - i * 60e3), shiftId: 'old' };
  for (let i = 0; i < 25; i++) docs['shops/shopa/ledger/l' + i] = { cid: 'k1', type: i % 2 ? 'payment' : 'credit', amount: 5 + i, ref: 'r' + i, by: 'CAS1', uid: 'casA1', t: T(NOW - i * 3600e3) };
  for (let i = 0; i < 29; i++) docs['shops/shopa/shifts/old' + i] = { uid: 'casA1', by: 'CAS1', openingCash: 10, cashSales: 5, status: 'closed', actualCash: 15, expectedCash: 15, openedAt: T(NOW - (i + 2) * DAY), v: 2 };
  return { docs, users: { [E('mgra', 'shopa')]: { uid: 'mgrA', pass: 'mgrpass12' }, [E('cas1', 'shopa')]: { uid: 'casA1', pass: 'caspass12' } } };
}
(async () => {
  const srv = http.createServer((q, r) => { const f = path.join(root, q.url === '/' ? 'index.html' : q.url.split('?')[0]); fs.readFile(f, (e, d) => { if (e) { r.statusCode = 404; r.end(); } else { r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : 'application/octet-stream'); r.end(d); } }); }).listen(0);
  await new Promise(r => srv.on('listening', r)); const base = 'http://127.0.0.1:' + srv.address().port; const br = await chromium.launch();
  async function open(ctx0) {
    const ctx = ctx0 || await br.newContext({ viewport: { width: 400, height: 800 }, acceptDownloads: true }); const page = await ctx.newPage();
    await page.addInitScript(s => { window.__SEED = s; localStorage.setItem('fb_cfg', JSON.stringify({ apiKey: 'x', projectId: 'demo' })); }, seed());
    await page.addInitScript(() => { setInterval(() => { const bg = document.querySelector('.dlg-bg:not([data-bot])'); if (!bg || window.__manual) return; bg.dataset.bot = 1;
      setTimeout(() => { const t = bg.querySelector('h3').textContent, f = bg.querySelectorAll('input'); if (t === 'تسجيل دفعة') f[0].value = window.__payAmt; (window.__dlgLog = window.__dlgLog || []).push(t); bg.querySelector('.dlg-ok').click(); }, 120); }, 100); });
    await page.route(/gstatic\.com/, r => r.fulfill({ contentType: 'text/javascript', body: /app-compat/.test(r.request().url()) ? shim : '' }));
    await page.route(/fonts\.googleapis\.com/, r => r.fulfill({ body: '' }));
    const errs = []; page.on('pageerror', e => errs.push(e.message)); page.errs = errs; await page.goto(base + '/'); return page;
  }
  const login = async (p, u, pw) => { await p.fill('#lshop', 'shopa'); await p.fill('#luser', u); await p.fill('#pw', pw); await p.click('#lg'); await p.waitForTimeout(400); };
  const goTab = async (p, t) => { await p.evaluate(l => [...document.querySelectorAll('#tabsbar button')].find(b => b.textContent === l).click(), t); await p.waitForTimeout(400); };
  const store = p => p.evaluate(() => ({ docs: window.__store.docs, reads: window.__store.reads }));
  const ls = (p, k) => p.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), k);
  const cnt = (p, sel) => p.$$eval(sel, e => e.length);
  const sha = s => crypto.createHash('sha256').update(s).digest('hex');
  const setOnline = async (p, on) => { await p.evaluate(v => window.__setOffline(!v), on); await p.waitForTimeout(500); };

  // ===== A) pagination + date filters =====
  let p = await open(); await login(p, 'cas1', 'caspass12'); await goTab(p, 'فواتيري');
  let st = await store(p); const sr = st.reads.filter(r => r.k === 'list' && r.p === 'shops/shopa/sales');
  ok(sr.length === 1 && sr[0].n === 21, 'cashier invoices: first load reads 21 docs (20 + 1 to know there is more), not all 50 (' + (sr[0] && sr[0].n) + ')');
  ok(await cnt(p, '#mlist .inv-card') === 20 && !(await p.$eval('#mmore', e => e.classList.contains('hide'))), 'first page shows 20 invoices with a "load more" button');
  await p.click('#mmore'); await p.waitForTimeout(300); ok(await cnt(p, '#mlist .inv-card') === 40, 'load more: 40 shown');
  await p.click('#mmore'); await p.waitForTimeout(300); ok(await cnt(p, '#mlist .inv-card') === 45 && (await p.$eval('#mmore', e => e.classList.contains('hide'))), 'last page: 45 invoices for today, no more button');
  ok((await p.textContent('#mcnt')) === '45' && (await p.textContent('#mtot')).replace(/,/g, '') === '450', 'totals describe the displayed invoices (45 / 450)');
  const y = new Date(NOW - DAY), yk = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
  await p.fill('#mday', yk); await p.fill('#mday2', yk); await p.dispatchEvent('#mday2', 'change'); await p.waitForTimeout(400);
  ok(await cnt(p, '#mlist .inv-card') === 5 && (await p.textContent('#mtot')).replace(/,/g, '') === '100', 'date filter (yesterday): 5 invoices, 100');
  await p.evaluate(() => { window.__store.needIndex = true; }); await p.fill('#mday', yk); await p.dispatchEvent('#mday', 'change'); await p.waitForTimeout(400);
  const td = new Date(NOW), tk = td.getFullYear() + '-' + String(td.getMonth() + 1).padStart(2, '0') + '-' + String(td.getDate()).padStart(2, '0');
  await p.fill('#mday', tk); await p.fill('#mday2', tk); await p.dispatchEvent('#mday2', 'change'); await p.waitForTimeout(400);
  ok(await cnt(p, '#mlist .inv-card') === 20, 'missing composite index: falls back (client-side paging) and still shows page 1 of 45');
  await p.click('#mmore'); await p.click('#mmore'); await p.waitForTimeout(400); ok(await cnt(p, '#mlist .inv-card') === 45, 'fallback: pages through all 45');
  await p.evaluate(() => { window.__store.needIndex = false; });
  // customers: pages, search, accounts only for visible
  await goTab(p, 'العملاء'); st = await store(p);
  const ag = st.reads.filter(r => r.k === 'get' && r.p.includes('/customerAccounts/')).length, al = st.reads.filter(r => r.k === 'list' && r.p.endsWith('/customerAccounts')).length;
  ok(await cnt(p, '#clist .inv-card') === 20 && ag === 20 && al === 0, 'customers: 20 shown, 20 account reads (not the whole accounts collection)');
  await p.click('#cmore'); await p.waitForTimeout(400); ok(await cnt(p, '#clist .inv-card') === 40, 'customers: load more -> 40');
  await p.fill('#csearch', 'عميل 4'); await p.waitForTimeout(400); const names = await p.$$eval('#clist .inv-card .h span:first-child', e => e.map(x => x.textContent));
  ok(names.length > 0 && names.every(n => n.includes('عميل 4')), 'customer search filters by name (' + names.length + ')');
  await p.fill('#csearch', ''); await p.waitForTimeout(300);
  await p.click('#cdebtall'); await p.waitForTimeout(400); ok((await p.textContent('#cdebtall')).includes('20') && (await p.textContent('#cdebtall')).includes('45'), 'total debt is computed on demand (reads all accounts only when asked)');
  // ledger paging, newest first
  await p.fill('#csearch', 'أبو'); await p.waitForTimeout(300); await p.locator('#clist .inv-card', { hasText: 'أبو سعد' }).locator('button', { hasText: 'كشف الحساب' }).click(); await p.waitForTimeout(500);
  ok(await cnt(p, '#cledl .inv-card') === 20 && !(await p.$eval('#lmore', e => e.classList.contains('hide'))), 'ledger: first 20 of 25 entries');
  await p.click('#lmore'); await p.waitForTimeout(300); ok(await cnt(p, '#cledl .inv-card') === 25 && (await p.$eval('#lmore', e => e.classList.contains('hide'))), 'ledger: remaining 5, no more button');
  ok(p.errs.length === 0, 'no JS errors (pagination): ' + p.errs.join('|')); await p.context().close();

  // manager: shift history pages + date filter
  p = await open(); await login(p, 'mgra', 'mgrpass12'); await goTab(p, 'الورديات');
  ok(await cnt(p, '#shiftHistory .inv-card') === 20 && !(await p.$eval('#smore', e => e.classList.contains('hide'))), 'manager shifts: first page 20 of 30');
  await p.click('#smore'); await p.waitForTimeout(300); ok(await cnt(p, '#shiftHistory .inv-card') === 30 && (await p.$eval('#smore', e => e.classList.contains('hide'))), 'manager shifts: all 30 after one more page');
  const f = new Date(NOW - 5 * DAY), fk = f.getFullYear() + '-' + String(f.getMonth() + 1).padStart(2, '0') + '-' + String(f.getDate()).padStart(2, '0');
  await p.fill('#sfrom', fk); await p.dispatchEvent('#sfrom', 'change'); await p.waitForTimeout(400);
  const nf = await cnt(p, '#shiftHistory .inv-card'); ok(nf >= 4 && nf <= 5, 'shift date filter (last 5 days): ' + nf + ' shifts');
  await p.context().close();

  // ===== B) offline payments: saved first, sent once, never lost =====
  p = await open(); await login(p, 'cas1', 'caspass12'); await goTab(p, 'العملاء');
  const payBtn = () => p.locator('#clist .inv-card', { hasText: 'أبو سعد' }).locator('button', { hasText: 'تسجيل دفعة' });
  await setOnline(p, false); ok(!(await p.$eval('#offl', e => e.classList.contains('hide'))), 'offline banner is shown');
  await p.evaluate(() => { window.__payAmt = '5'; }); await payBtn().click(); await p.waitForTimeout(900);
  let q = await ls(p, 'pendpay_shopa_casA1'); st = await store(p);
  ok(q && q.length === 1 && q[0].amount === 5 && q[0].shiftId === 'sh1' && q[0].method === 'cash', 'offline: payment kept in the local queue with its shift');
  ok(!Object.keys(st.docs).some(k => k.startsWith('shops/shopa/payments/')) && st.docs['shops/shopa/customerAccounts/k1'].balance === 20, 'offline: nothing written to the server yet');
  ok((await p.textContent('#clist')).includes('بعد دفعة معلّقة') && !(await p.$eval('#pfail', e => e.classList.contains('hide'))), 'offline: customer card shows the pending payment, pending box visible');
  await p.reload(); await p.waitForTimeout(600); // page closed/reopened while offline: queue must survive
  q = await ls(p, 'pendpay_shopa_casA1'); ok(q && q.length === 1, 'payment queue survives a page reload');
  await setOnline(p, true); await p.waitForTimeout(800);
  st = await store(p); const pays = Object.entries(st.docs).filter(([k]) => k.startsWith('shops/shopa/payments/'));
  ok(pays.length === 1 && st.docs['shops/shopa/customerAccounts/k1'].balance === 15 && st.docs['shops/shopa/shifts/sh1'].cashIn === 5, 'back online: sent exactly once (balance 20->15, shift cashIn 5)');
  ok((await ls(p, 'pendpay_shopa_casA1')).length === 0, 'queue is empty after success');
  await p.evaluate(() => window.dispatchEvent(new Event('online'))); await p.waitForTimeout(500); st = await store(p);
  ok(Object.keys(st.docs).filter(k => k.startsWith('shops/shopa/payments/')).length === 1 && st.docs['shops/shopa/customerAccounts/k1'].balance === 15, 'repeated "online" events do not duplicate the payment');
  // ack lost: server applied the write but the reply never came
  await goTab(p, 'العملاء'); await p.fill('#csearch', 'أبو'); await p.waitForTimeout(300);
  await p.evaluate(() => { window.__store.loseAckNextCommit = true; window.__payAmt = '3'; }); await payBtn().click(); await p.waitForTimeout(1500); st = await store(p);
  ok(Object.keys(st.docs).filter(k => k.startsWith('shops/shopa/payments/')).length === 2 && st.docs['shops/shopa/customerAccounts/k1'].balance === 12 && (await ls(p, 'pendpay_shopa_casA1')).length === 0, 'lost acknowledgement: confirmed on the server, recorded once (balance 12), queue cleared');
  // rejected by the server: moved to a visible failed list, never silently dropped
  await p.evaluate(() => { window.__store.failNextCommit = true; window.__payAmt = '2'; }); await payBtn().click(); await p.waitForTimeout(1500);
  const ff = await ls(p, 'failpay_shopa_casA1'); ok(ff && ff.length === 1 && ff[0].amount === 2 && (await ls(p, 'pendpay_shopa_casA1')).length === 0, 'rejected payment moves to the failed list (kept, not lost)');
  ok((await p.textContent('#pfail')).includes('دفعة مرفوضة') && (await p.textContent('#clist')).includes('الدين: 12'), 'failed payment is shown to the user and does not change the displayed debt');
  await p.locator('#pfail button', { hasText: 'إزالة' }).click(); await p.waitForTimeout(500); ok(((await ls(p, 'failpay_shopa_casA1')) || []).length === 0, 'user can dismiss a reviewed failed payment');
  ok(p.errs.length === 0, 'no JS errors (offline payments): ' + p.errs.join('|')); await p.context().close();

  // ===== C) offline start from the local cache + offline sale =====
  const ctx = await br.newContext({ viewport: { width: 400, height: 800 } }); p = await open(ctx); await login(p, 'cas1', 'caspass12');
  const online = await cnt(p, '#sell .prod'); ok(online === 2, 'online start shows the 2 products');
  await p.evaluate(() => window.__setOffline(true)); await p.reload(); await p.waitForTimeout(900);
  ok((await cnt(p, '#sell .prod')) === 2 && !(await p.$eval('#offl', e => e.classList.contains('hide'))), 'offline restart: products come from the local cache, banner shown');
  const tabsOff = await p.$$eval('#tabsbar button', b => b.map(x => x.textContent)); ok(tabsOff.includes('فواتيري') && tabsOff.includes('الوردية'), 'offline restart: tabs are available (' + tabsOff.join('،') + ')');
  await p.click('#sell .prod >> nth=0'); await p.click('#pay'); await p.waitForTimeout(1200);
  const ps = await ls(p, 'pend_shopa_casA1'); ok(ps && ps.length === 1 && ps[0].shiftId === 'sh1', 'offline sale is saved in the queue with the cached shift');
  await setOnline(p, true); await p.waitForTimeout(900); st = await store(p);
  const sales = Object.entries(st.docs).filter(([k, v]) => k.startsWith('shops/shopa/sales/') && !/\/(s|y)\d+$/.test(k));
  ok(sales.length === 1 && (await ls(p, 'pend_shopa_casA1')).length === 0 && st.docs['shops/shopa/shifts/sh1'].cashSales === 10, 'reconnected: the sale is recorded once and the shift counter moved once');
  await p.context().close();
  // a different user on the same device never sees another user's cache
  p = await open(); await login(p, 'mgra', 'mgrpass12'); const k = await p.evaluate(() => Object.keys(localStorage).filter(x => x.startsWith('cache_') || x.startsWith('prof_'))); ok(k.every(x => x.includes('mgrA')), 'cache keys are per user (' + k.join(',') + ')');

  // ===== D) backup export + safe restore (manager) =====
  await goTab(p, 'نسخ احتياطي');
  let [dl] = await Promise.all([p.waitForEvent('download'), p.click('#bjson')]); const jtxt = fs.readFileSync(await dl.path(), 'utf8'); const J = JSON.parse(jtxt);
  ok(J.format === 'grocery-pos-backup' && J.version === 1 && J.shop === 'shopa' && /^backup-shopa-.*\.json$/.test(dl.suggestedFilename()), 'JSON export: format/version/shop + file name');
  ok(J.checksum === sha(JSON.stringify(J.data)), 'JSON export: checksum matches the data');
  ok(J.counts.products === 2 && J.counts.customers === 45 && J.counts.sales === 50 && J.counts.shifts === 30 && Object.values(J.data.members).every(m => !('authEmail' in m)), 'JSON export: counts correct, member emails not exported');
  ok(!Object.keys(J.data).some(c => Object.keys(J.data[c]).some(id => id.includes('shopb'))) && !jtxt.includes('shopb'), 'JSON export: only this shop data');
  [dl] = await Promise.all([p.waitForEvent('download'), p.click('#bcsv')]); const c1 = fs.readFileSync(await dl.path(), 'utf8');
  ok(c1.charCodeAt(0) === 0xFEFF && c1.split('\r\n').length === 4 && c1.includes("'=SUM(A1)") && c1.includes(',7,'), 'CSV products: BOM, 2 rows + header, cost included, formula cell neutralised');
  await p.selectOption('#bcsvk', 'sales'); [dl] = await Promise.all([p.waitForEvent('download'), p.click('#bcsv')]); const c2 = fs.readFileSync(await dl.path(), 'utf8'); ok(c2.trim().split('\r\n').length === 51, 'CSV sales: one row per line item (50 + header)');
  await p.fill('#bfrom', tk); await p.fill('#bto', tk); await p.selectOption('#bcsvk', 'sales'); [dl] = await Promise.all([p.waitForEvent('download'), p.click('#bcsv')]); ok(fs.readFileSync(await dl.path(), 'utf8').trim().split('\r\n').length === 46, 'CSV sales with date range: only today (45 + header)');
  await p.fill('#bfrom', ''); await p.fill('#bto', '');
  const mk = (mut) => { const j = JSON.parse(jtxt); mut(j); if (!j.__keepSum) j.checksum = sha(JSON.stringify(j.data)); return Buffer.from(JSON.stringify(j)); };
  const feed = async (buf, name = 'b.json') => { await p.setInputFiles('#bfile', { name, mimeType: 'application/json', buffer: buf }); await p.waitForTimeout(900); return p.textContent('#rmsg'); };
  const writes0 = () => p.evaluate(() => window.__store.writes.length);
  let w = await writes0(); let m = await feed(Buffer.from('not json')); ok(m.includes('ليس JSON') && (await writes0()) === w, 'restore: non-JSON refused');
  m = await feed(Buffer.from('{"a":1}')); ok(m.includes('ملف غير معروف'), 'restore: unknown format refused');
  m = await feed(mk(j => { j.shop = 'shopb'; })); ok(m.includes('محلًا آخر') && (await writes0()) === w, 'restore: another shop backup refused (isolation)');
  m = await feed(mk(j => { j.data.products.p1.price = 1; j.__keepSum = true; j.checksum = J.checksum; })); ok(m.includes('معدَّل') && (await writes0()) === w, 'restore: tampered file refused (checksum)');
  m = await feed(mk(j => { })); ok(m.includes('لا يوجد ما يُضاف') && (await writes0()) === w, 'restore: backup of the same data adds nothing and writes nothing (no duplicates)');
  const NEWP = { name: 'منتج مستعاد', code: '999', price: 7, qty: 3, active: true };
  m = await feed(mk(j => { j.data.products.pNew = NEWP; j.data.products.pDupName = { name: 'أرز', price: 1, qty: 1 }; j.data.products.pBad = { name: 'سالب', price: -1, qty: 1 }; j.data.products['bad/id'] = NEWP; j.data.products.pFrac = { name: 'كسر', price: 1, qty: 1.5 };
    j.data.costHistory.hn = { pid: 'pNew', cost: 4, t: { __ts: 5 } }; j.data.customers.kNew = { name: 'عميل مستعاد', phone: '700', creditEnabled: true, closed: false }; j.data.customers.k1 = { name: 'أبو سعد', phone: '771001' }; j.data.customerAccounts.kNew = { balance: 99 }; j.data.customerAccounts.k1 = { balance: 500 }; }));
  st = await store(p); const pn = st.docs['shops/shopa/products/pNew'], kn = st.docs['shops/shopa/customers/kNew'];
  ok(m.includes('اكتملت') && pn && pn.name === 'منتج مستعاد' && pn.qty === 3 && pn.price === 7, 'restore: new product added with its original id');
  ok(Object.values(st.docs).some(v => v.kind === 'product-create' && v.target === 'pNew') && st.docs['shops/shopa/stockMoves/' + pn.lastAudit + '_pNew'].reason === 'initial' && st.docs['shops/shopa/costHistory/' + pn.lastAudit + '_pNew'].cost === 4, 'restore: product has audit + initial stock move + cost entry (rules shape)');
  ok(kn && kn.creditEnabled === false && st.docs['shops/shopa/customerAccounts/kNew'].balance === 0 && st.docs['shops/shopa/customerAccounts/k1'].balance === 20, 'restore: customer added with balance 0 and credit off; existing debts never overwritten');
  ok(!st.docs['shops/shopa/products/pDupName'] && !st.docs['shops/shopa/products/pBad'] && !st.docs['shops/shopa/products/pFrac'] && !Object.keys(st.docs).some(k => k.includes('bad/id')) && st.docs['shops/shopa/products/p1'].price === 10 && st.docs['shops/shopa/products/p1'].qty === 50, 'restore: duplicates/invalid skipped, existing product untouched');
  const w2 = await writes0(); await p.waitForTimeout(300);
  m = await feed(mk(j => { j.data.products.pNew = NEWP; j.data.customers.kNew = { name: 'عميل مستعاد', phone: '700' }; })); ok(m.includes('لا يوجد ما يُضاف') && (await writes0()) === w2, 'restore again: idempotent, no second copy');
  const dl2 = await p.evaluate(() => window.__dlgLog.filter(t => t === 'استعادة من النسخة الاحتياطية').length); ok(dl2 === 1, 'restore asks for confirmation (preview) before writing');
  ok(p.errs.length === 0, 'no JS errors (backup): ' + p.errs.join('|')); await p.context().close();
  // cashier cannot reach the backup tab
  p = await open(); await login(p, 'cas1', 'caspass12'); ok(!(await p.$$eval('#tabsbar button', b => b.map(x => x.textContent))).includes('نسخ احتياطي'), 'cashier has no backup tab'); await p.context().close();
  await br.close(); srv.close(); console.log(fails ? `\n${fails} FAILED` : '\nALL P1 UI CHECKS PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
