// Offline-first test on an emulated phone (Pixel 7) with the REAL service worker:
// instant open with no network, selling offline, queue survives reloads, auto-sync on reconnect (no duplicates/loss),
// gradual retry (no hammering), full-storage safety, and no sensitive data left on the device after logout.
const { chromium, devices } = require('playwright'); const fs = require('fs'); const path = require('path'); const http = require('http');
const root = path.join(__dirname, '..', '..'); const shim = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const E = (u, s) => `${u}@${s}.pos.invalid`; const T = (ms) => ({ ms }); const NOW = Date.now();
const seed = () => ({
  docs: {
    'admins/root': { x: 1 }, 'shops/shopa': { name: 'بقالة أ', active: true },
    'shops/shopa/members/mgrA': { username: 'mgra', displayName: 'MGRA', role: 'manager', active: true, authEmail: E('mgra', 'shopa'), mustChangePassword: false },
    'shops/shopa/members/casA1': { username: 'cas1', displayName: 'CAS1', role: 'cashier', active: true, authEmail: E('cas1', 'shopa'), mustChangePassword: false, activeShiftId: 'sh1' },
    'shops/shopa/perms/casA1': { cash: true, credit: true, customersEdit: false, customersView: true, payments: true, profits: false, reports: false, closeAccount: false },
    'shops/shopa/products/p1': { name: 'أرز', code: '111', price: 10, qty: 50, active: true, updatedAt: T(1) },
    'shops/shopa/products/p2': { name: 'سكر', code: '222', price: 4, qty: 3, active: true, updatedAt: T(2) },
    'shops/shopa/costHistory/h1': { pid: 'p1', cost: 7, lastAudit: 'h', by: 'MGRA', uid: 'mgrA', t: T(1) },
    'shops/shopa/customers/k1': { name: 'أبو سعد', phone: '777', creditEnabled: true, closed: false }, 'shops/shopa/customerAccounts/k1': { balance: 30 },
    'shops/shopa/shifts/sh1': { uid: 'casA1', by: 'CAS1', openingCash: 100, cashSales: 0, status: 'open', openedAt: T(NOW - 1000), v: 2 },
  }, users: { [E('mgra', 'shopa')]: { uid: 'mgrA', pass: 'mgrpass12' }, [E('cas1', 'shopa')]: { uid: 'casA1', pass: 'caspass12' } },
});
(async () => {
  const srv = http.createServer((q, r) => { const f = path.join(root, q.url === '/' ? 'index.html' : q.url.split('?')[0]); fs.readFile(f, (e, d) => { if (e) { r.statusCode = 404; r.end(); } else { r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : f.endsWith('.js') ? 'text/javascript' : f.endsWith('.json') ? 'application/json' : 'image/png'); r.setHeader('etag', '"' + d.length + '"'); r.end(d); } }); }).listen(0);
  await new Promise(r => srv.on('listening', r)); const base = 'http://127.0.0.1:' + srv.address().port; const br = await chromium.launch();
  async function mk() {
    const ctx = await br.newContext({ ...devices['Pixel 7'], serviceWorkers: 'allow', acceptDownloads: true });
    await ctx.addInitScript(s => { window.__SEED = s; localStorage.setItem('fb_cfg', JSON.stringify({ apiKey: 'x', projectId: 'demo' })); }, seed());
    await ctx.addInitScript(() => { setInterval(() => { const bg = document.querySelector('.dlg-bg:not([data-bot])'); if (!bg || window.__manual) return; bg.dataset.bot = 1;
      setTimeout(() => { const t = bg.querySelector('h3').textContent; (window.__dlgLog = window.__dlgLog || []).push(t); bg.querySelector('.dlg-ok').click(); }, 120); }, 100); });
    await ctx.route(/gstatic\.com/, r => r.fulfill({ contentType: 'text/javascript', body: /app-compat/.test(r.request().url()) ? shim : '' }));
    await ctx.route(/fonts\.googleapis\.com/, r => r.fulfill({ body: '' }));
    return ctx;
  }
  const login = async (p, u, pw) => { await p.fill('#lshop', 'shopa'); await p.fill('#luser', u); await p.fill('#pw', pw); await p.click('#lg'); await p.waitForSelector('#tabsbar button', { timeout: 8000 }); await p.waitForTimeout(300); };
  const ls = (p, k) => p.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), k);
  const store = p => p.evaluate(() => window.__store.docs);
  const chip = p => p.textContent('#sync');
  const sales = async p => Object.keys(await store(p)).filter(k => /^shops\/shopa\/sales\//.test(k));
  const pageOf = async (ctx) => { const p = await ctx.newPage(); p.errs = []; p.on('pageerror', e => p.errs.push(e.message)); await p.goto(base + '/'); return p; };
  const setNet = async (ctx, p, on) => { await ctx.setOffline(!on); await p.evaluate(v => window.__setOffline(!v), on); await p.waitForTimeout(300); };

  // ===== 1) first (online) visit installs the service worker + caches the shell and Firebase libs =====
  let ctx = await mk(), p = await pageOf(ctx); await login(p, 'cas1', 'caspass12');
  await p.evaluate(() => navigator.serviceWorker.ready.then(() => true)); await p.waitForTimeout(800);
  const keys = await p.evaluate(async () => { const out = []; for (const k of await caches.keys()) { const c = await caches.open(k); (await c.keys()).forEach(r => out.push(r.url)); } return out; });
  ok(keys.some(u => u.endsWith('/index.html') || u.endsWith('/')) && keys.filter(u => u.includes('firebase-') && u.includes('gstatic')).length === 3, 'service worker cached the app shell + the 3 Firebase libraries (' + keys.length + ' entries)');
  ok(keys.every(u => !/firestore\.googleapis|identitytoolkit|securetoken/.test(u)), 'no Firestore/Auth (financial/permission) responses are ever cached by the service worker');
  ok((await p.$$eval('#sell .prod', e => e.length)) === 2 && /متزامن/.test(await chip(p)), 'online: products shown, status "synced"');

  // ===== 2) instant open with NO network =====
  await setNet(ctx, p, false);
  const t0 = Date.now(); await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('#sell .prod', { timeout: 5000 }); const dt = Date.now() - t0;
  ok(dt < 3000, 'offline cold start: app + products on screen in ' + dt + 'ms (from the service worker + local cache, no network)');
  ok(/غير متصل/.test(await chip(p)) && !(await p.$eval('#offl', e => e.classList.contains('hide'))), 'offline: status chip + banner say "offline"');
  const tabs = await p.$$eval('#tabsbar button', b => b.map(x => x.textContent)); ok(tabs.includes('الوردية') && tabs.includes('فواتيري') && tabs.includes('العملاء'), 'offline: permissions loaded from the local cache (' + tabs.join('،') + ')');
  ok(await p.evaluate(() => !!activeShift && activeShift.id === 'sh1'), 'offline: open shift restored from the local cache');

  // ===== 3) sell offline: saved locally at once, next sale not blocked =====
  await p.click('#sell .prod >> nth=0'); const t1 = Date.now(); await p.click('#pay'); await p.waitForTimeout(150);
  ok(Date.now() - t1 < 1500 && (await p.evaluate(() => Object.keys(cart).length)) === 0, 'sale saved locally; cart cleared immediately (no waiting for the network)');
  ok((await ls(p, 'pend_shopa_casA1')).length === 1 && /1/.test(await chip(p)), 'queue holds 1 sale; chip shows the pending count (' + (await chip(p)) + ')');
  await p.click('#sell .prod >> nth=0'); await p.click('#pay'); await p.waitForTimeout(150);
  ok((await ls(p, 'pend_shopa_casA1')).length === 2 && (await p.evaluate(() => stockOf(prods.find(x => x.id === 'p1')))) === 48, 'second sale not blocked; displayed stock already minus queued sales (48)');
  for (let i = 0; i < 3; i++) await p.click('#sell .prod >> nth=1');   // sugar: only 3 in stock
  await p.click('#pay'); await p.waitForTimeout(150); await p.click('#sell .prod >> nth=1'); await p.waitForTimeout(150);
  ok((await p.evaluate(() => stockOf(prods.find(x => x.id === 'p2')))) === 0 && (await p.evaluate(() => (cart.p2 || 0))) === 0, 'cannot oversell stock that is already queued (sugar 0, cart empty)');
  ok((await sales(p)).length === 0, 'nothing reached the server while offline');
  await p.click('#sync'); ok((await p.textContent('#syncp')).includes('فواتير معلّقة') && (await p.textContent('#syncp')).includes('3'), 'sync panel lists the 3 pending sales'); await p.click('#sync');
  await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('#sell .prod'); await p.waitForTimeout(400);
  ok((await ls(p, 'pend_shopa_casA1')).length === 3 && /3/.test(await chip(p)), 'queue (3) survives a restart while offline');

  // ===== 4) reconnect: automatic sync, exactly once =====
  await setNet(ctx, p, true); await p.waitForTimeout(1500);
  let d = await store(p); const ks = await sales(p);
  ok(ks.length === 3 && d['shops/shopa/shifts/sh1'].cashSales === 32 && d['shops/shopa/products/p1'].qty === 48 && d['shops/shopa/products/p2'].qty === 0, 'reconnected: 3 sales recorded once (shift cashSales 32, stock 48/0)');
  ok((await ls(p, 'pend_shopa_casA1')).length === 0 && /متزامن/.test(await chip(p)) && (await ls(p, 'lastsync_shopa_casA1')) > 0, 'queue empty, status "synced", last-sync time stored');
  await p.evaluate(() => { window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); }); await p.waitForTimeout(500);
  ok((await sales(p)).length === 3, 'repeated online/visibility events do not duplicate anything');
  ok(p.errs.length === 0, 'no JS errors (offline flow): ' + p.errs.join('|')); await ctx.close();

  // ===== 5) flaky connection: gradual retry, no hammering, then success =====
  ctx = await mk(); p = await ctx.newPage(); p.errs = []; await p.clock.install({ time: new Date(NOW) }); await p.goto(base + '/'); await login(p, 'cas1', 'caspass12');
  await p.evaluate(() => { window.__store.flaky = true; window.__store.commitAttempts = 0; });     // browser "online" but the server is unreachable
  await p.click('#sell .prod >> nth=0'); await p.click('#pay'); await p.clock.runFor(1000);
  const a1 = await p.evaluate(() => window.__store.commitAttempts); await p.clock.runFor(60 * 1000); const a2 = await p.evaluate(() => window.__store.commitAttempts);
  await p.clock.runFor(10 * 60 * 1000); const a3 = await p.evaluate(() => window.__store.commitAttempts);
  ok(a1 >= 1 && a2 <= 6 && a3 <= 12, 'retries are spaced out (attempts: first second ' + a1 + ', first minute ' + a2 + ', 11 minutes ' + a3 + ') — not hammering');
  ok((await p.evaluate(() => SY.fails)) >= 3 && (await ls(p, 'pend_shopa_casA1')).length === 1 && (await sales(p)).length === 0, 'sale still safe in the queue after repeated failures');
  await p.evaluate(() => { window.__store.flaky = false; }); await p.clock.runFor(6 * 60 * 1000); await p.waitForTimeout(300);
  ok((await sales(p)).length === 1 && (await ls(p, 'pend_shopa_casA1')).length === 0 && /متزامن/.test(await chip(p)), 'connection back: next scheduled retry delivers it once');
  const idle = await p.evaluate(() => window.__store.commitAttempts); await p.clock.runFor(30 * 60 * 1000); ok((await p.evaluate(() => window.__store.commitAttempts)) === idle, 'idle with an empty queue: no timers, no network activity');
  await ctx.close();

  // ===== 6) payments offline + lost ack are covered in p1-smoke; here: storage full must never lose a sale =====
  ctx = await mk(); p = await pageOf(ctx); await login(p, 'cas1', 'caspass12');
  await p.evaluate(() => { const s = Storage.prototype.setItem; window.__origSet = s; Storage.prototype.setItem = function (k, v) { if (String(k).startsWith('pend_')) throw new DOMException('full', 'QuotaExceededError'); return s.call(this, k, v); }; });
  await p.click('#sell .prod >> nth=0'); await p.click('#pay'); await p.waitForTimeout(300);
  ok((await p.evaluate(() => Object.keys(cart).length)) === 1 && (await sales(p)).length === 0 && (await p.textContent('#toast')).includes('التخزين ممتلئ'), 'storage full: sale refused loudly, cart kept, nothing silently lost');
  await p.evaluate(() => { Storage.prototype.setItem = window.__origSet; }); await p.click('#pay'); await p.waitForTimeout(800);
  ok((await sales(p)).length === 1, 'after space is available the same cart is sold normally');

  // ===== 7) security / privacy =====
  const prodsCache = await ls(p, 'cache_prods_shopa_casA1'); const raw = await p.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('cache_') || k.startsWith('prof_')).map(([k, v]) => k + '=' + v).join('\n'));
  ok(prodsCache && prodsCache.v.length === 2 && !/cost/i.test(raw) && !/authEmail|password|token/i.test(raw), 'local cache holds no cost/profit, emails or credentials');
  await p.click('#sell .prod >> nth=0'); await p.evaluate(() => window.__setOffline(true)); await p.click('#pay'); await p.waitForTimeout(300);
  await p.click('#out'); await p.waitForTimeout(800);
  ok((await p.evaluate(() => window.__dlgLog || [])).includes('عمليات غير مرسلة'), 'logout with unsent operations asks for confirmation first');
  const left = await p.evaluate(() => Object.keys(localStorage)); ok(!left.some(k => k.startsWith('cache_') || k.startsWith('prof_')) && left.includes('pend_shopa_casA1'), 'logout wipes cached data + profile but KEEPS the unsent queue');
  ok(!(await p.$eval('#gate', e => e.classList.contains('hide'))), 'login screen shown after logout');
  await p.evaluate(() => window.__setOffline(false)); await p.waitForTimeout(300);
  await login(p, 'mgra', 'mgrpass12'); const mg = await p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('cache_')));
  ok(mg.every(k => k.endsWith('_mgrA')) && (await p.evaluate(() => Object.keys(cart).length)) === 0, 'another user on the same device only gets his own cache (' + mg.join(',') + ')');
  await p.click('#out'); await p.waitForTimeout(500); await login(p, 'cas1', 'caspass12'); await p.waitForTimeout(1500);
  ok((await sales(p)).length === 2 && (await ls(p, 'pend_shopa_casA1')).length === 0, 'cashier logs in again: the kept offline sale is delivered once');
  // deactivated account is signed out as soon as the server is reachable, queue stays
  await p.evaluate(() => window.__setOffline(true)); await p.click('#sell .prod >> nth=0'); await p.click('#pay'); await p.waitForTimeout(300);
  await p.evaluate(() => { localStorage.setItem('fake_failcommit', '1'); window.__setOffline(false); }); await p.addInitScript(() => { window.__SEED.docs['shops/shopa/members/casA1'].active = false; }); await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForTimeout(1500);
  ok(!(await p.$eval('#gate', e => e.classList.contains('hide'))) && !(await p.evaluate(() => Object.keys(localStorage))).some(k => k.startsWith('prof_')), 'deactivated cashier: signed out after the background check, profile wiped');
  ok((await ls(p, 'pend_shopa_casA1')) && (await ls(p, 'pend_shopa_casA1')).length === 1, 'unsent sale of the deactivated user is still preserved (not deleted)');
  ok(p.errs.length === 0, 'no JS errors (security flow): ' + p.errs.join('|')); await ctx.close();
  await br.close(); srv.close(); console.log(fails ? `\n${fails} FAILED` : '\nALL OFFLINE-FIRST CHECKS PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
