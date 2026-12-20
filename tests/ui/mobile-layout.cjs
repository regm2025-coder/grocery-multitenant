// Mobile layout test: every tab, for manager / cashier / super admin, at phone sizes.
// Checks: no horizontal page scroll, nothing wider than the viewport (tables scroll INSIDE their card),
// content centred with equal side margins, nav usable (visible, scrollable, >=40px touch targets).
// SHOT_DIR=<dir> additionally saves a screenshot per tab/size.
const { chromium } = require('playwright'); const fs = require('fs'); const path = require('path'); const http = require('http');
const root = path.join(__dirname, '..', '..'); const shim = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const E = (u, s) => `${u}@${s}.pos.invalid`; const T = (ms) => ({ ms });
const seed = () => {
  const m = (uid, un, role, over = {}) => [`shops/shopa/members/${uid}`, { username: un, displayName: un.toUpperCase(), role, active: true, authEmail: E(un, 'shopa'), mustChangePassword: false, ...over }];
  const pr = (id, n, price, qty) => [`shops/shopa/products/${id}`, { name: n, code: String(100 + qty), price, qty, active: true }];
  const now = Date.now();
  const docs = Object.fromEntries([
    ['admins/root', { x: 1 }], ['shops/shopa', { name: 'بقالة أ', active: true }],
    m('mgrA', 'mgra', 'manager'), m('casA1', 'cas1', 'cashier', { activeShiftId: 'sh1' }), m('casB', 'cas2', 'cashier'),
    ['shops/shopa/shifts/sh1', { uid: 'casA1', by: 'CAS1', openingCash: 100, cashSales: 40, cashIn: 5, cashRefunds: 0, status: 'open', openedAt: T(now), v: 2 }],
    ['shops/shopa/shifts/sh0', { uid: 'casB', by: 'CAS2', openingCash: 50, cashSales: 120, status: 'closed', actualCash: 160, expectedCash: 170, openedAt: T(now - 9e7), v: 2 }],
    pr('p1', 'أرز بسمتي ممتاز كيس كبير 10 كجم', 10, 5), pr('p2', 'سكر', 4, 1), pr('p3', 'زيت دوار الشمس عبوة اقتصادية', 15, 12),
    ['shops/shopa/costHistory/h_p1_0', { pid: 'p1', cost: 7, t: T(0) }],
    ['shops/shopa/perms/casA1', { cash: true, credit: true, customersEdit: true, customersView: true, payments: true, profits: false, reports: true, closeAccount: false }],
    ['shops/shopa/perms/casB', { cash: true, credit: false, customersEdit: false, customersView: false, payments: false, profits: false, reports: false, closeAccount: false }],
    ['shops/shopa/customers/k1', { name: 'أبو سعد', phone: '777123456', creditEnabled: true, closed: false }], ['shops/shopa/customerAccounts/k1', { balance: 20 }],
    ['shops/shopa/sales/s1', { items: [{ pid: 'p1', n: 'أرز بسمتي ممتاز كيس كبير 10 كجم', q: 2, p: 10 }, { pid: 'p3', n: 'زيت', q: 1, p: 15 }], total: 35, pay: 'cash', by: 'CAS1', uid: 'casA1', t: { ms: now }, shiftId: 'sh1' }],
    ['shops/shopa/stockMoves/m1', { pid: 'p1', name: 'أرز', delta: -2, reason: 'sale', ref: 's1', by: 'CAS1', t: T(now) }],
    ['shops/shopa/audit/a1', { kind: 'stock-adjust', target: 'p1', detail: { from: 5, to: 6, reason: 'correction' }, by: 'MGRA', t: T(now) }],
  ]);
  const users = { [E('owner', 'admin')]: { uid: 'root', pass: 'rootpass1' }, [E('mgra', 'shopa')]: { uid: 'mgrA', pass: 'mgrpass12' }, [E('cas1', 'shopa')]: { uid: 'casA1', pass: 'caspass12' } };
  return { docs, users };
};
(async () => {
  const srv = http.createServer((q, r) => { const f = path.join(root, q.url === '/' ? 'index.html' : q.url.split('?')[0]); fs.readFile(f, (e, d) => { if (e) { r.statusCode = 404; r.end(); } else { r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : 'application/octet-stream'); r.end(d); } }); }).listen(0);
  await new Promise(r => srv.on('listening', r)); const base = 'http://127.0.0.1:' + srv.address().port; const br = await chromium.launch();
  const SIZES = [[360, 740], [393, 851], [412, 915], [320, 640]];
  async function open(w, h) {
    const ctx = await br.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }); const page = await ctx.newPage();
    await page.addInitScript(s => { window.__SEED = s; localStorage.setItem('fb_cfg', JSON.stringify({ apiKey: 'x', projectId: 'demo' })); }, seed());
    await page.route(/gstatic\.com/, r => r.fulfill({ contentType: 'text/javascript', body: /app-compat/.test(r.request().url()) ? shim : '' }));
    await page.route(/fonts\.googleapis\.com/, r => r.fulfill({ body: '' }));
    const errs = []; page.on('pageerror', e => errs.push(e.message)); page.errs = errs; await page.goto(base + '/'); return page;
  }
  const login = async (p, s, u, pw) => { await p.fill('#lshop', s); await p.fill('#luser', u); await p.fill('#pw', pw); await p.click('#lg'); await p.waitForTimeout(350); };
  // geometry audit, run in the page
  const audit = (p) => p.evaluate(() => {
    const vw = document.documentElement.clientWidth, out = { vw, sw: document.documentElement.scrollWidth, bad: [], wrap: null };
    const kids = [...document.querySelectorAll('.wrap > section, .wrap > header, .wrap > nav')].filter(k => k.getBoundingClientRect().width > 0 && getComputedStyle(k).display !== 'none').map(k => k.getBoundingClientRect()); out.wrap = { l: Math.min(...kids.map(k => k.left)), r: Math.min(...kids.map(k => vw - k.right)) };
    document.querySelectorAll('body *').forEach(e => {
      if (e.closest('.hide,.dlg-bg,#scan,.tabs') || getComputedStyle(e).display === 'none' || getComputedStyle(e).position === 'fixed') return;
      const r = e.getBoundingClientRect(); if (!r.width) return;
      if (r.right > vw + 1 || r.left < -1) { if (e.closest('.scroll')) return; out.bad.push((e.id ? '#' + e.id : e.tagName.toLowerCase() + (e.className ? '.' + String(e.className).split(' ')[0] : '')) + ' ' + Math.round(r.left) + '..' + Math.round(r.right)); }
    });
    out.bad = out.bad.slice(0, 6); return out;
  });
  const roles = [['manager', 'shopa', 'mgra', 'mgrpass12'], ['cashier', 'shopa', 'cas1', 'caspass12'], ['super', 'admin', 'owner', 'rootpass1']];
  for (const [w, h] of SIZES) for (const [rn, shop, user, pw] of roles) {
    const p = await open(w, h); await login(p, shop, user, pw);
    const tabs = await p.$$eval('#tabsbar button', b => b.map(x => x.textContent)); const tag = `${rn}@${w}`;
    ok(tabs.length > 0, `${tag}: tabs rendered (${tabs.join('،')})`);
    const nav = await p.evaluate(() => { const t = document.getElementById('tabsbar'), r = t.getBoundingClientRect(), vw = document.documentElement.clientWidth; return { visible: r.width > 0, fits: r.left >= -1 && r.right <= vw + 1, minH: Math.min(...[...t.querySelectorAll('button')].map(b => b.getBoundingClientRect().height)), scrolls: t.scrollWidth > t.clientWidth }; });
    ok(nav.visible && nav.fits && nav.minH >= 40, `${tag}: nav inside the screen, touch targets >= 40px (h=${Math.round(nav.minH)}, scrollable=${nav.scrolls})`);
    for (const label of tabs) {
      await p.click('#tabsbar button >> text=' + JSON.stringify(label).slice(1, -1), { timeout: 5000 }).catch(async () => { await p.evaluate(l => [...document.querySelectorAll('#tabsbar button')].find(b => b.textContent === l).click(), label); });
      await p.waitForTimeout(350); const a = await audit(p);
      ok(a.sw <= a.vw, `${tag}/${label}: no horizontal page scroll (${a.sw}<=${a.vw})`);
      ok(a.bad.length === 0, `${tag}/${label}: nothing outside the screen${a.bad.length ? ' -> ' + a.bad.join(' | ') : ''}`);
      ok(Math.abs(a.wrap.l - a.wrap.r) <= 1 && a.wrap.l >= 8 && a.wrap.l <= 20, `${tag}/${label}: content centred, equal side margins (${Math.round(a.wrap.l)}/${Math.round(a.wrap.r)})`);
      if (process.env.SHOT_DIR && w !== 320) await p.screenshot({ path: `${process.env.SHOT_DIR}/${rn}-${w}-${label.replace(/\s/g, '_')}.png`, fullPage: true });
    }
    ok(p.errs.length === 0, `${tag}: no JS errors ${p.errs.join('|')}`); await p.context().close();
  }
  // login screen too
  for (const [w, h] of SIZES) { const p = await open(w, h); const a = await audit(p); ok(a.sw <= a.vw && a.bad.length === 0, `login@${w}: fits the screen`); if (process.env.SHOT_DIR && w !== 320) await p.screenshot({ path: `${process.env.SHOT_DIR}/login-${w}.png`, fullPage: true }); await p.context().close(); }
  await br.close(); srv.close(); console.log(fails ? `\n${fails} FAILED` : '\nALL MOBILE LAYOUT CHECKS PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
