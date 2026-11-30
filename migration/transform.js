/* Pure transform: legacy data  ->  multi-shop documents.  No I/O, no Firebase.
 * Legacy:  products[{id,name,code,cost,price,base,since}]  +  days{ 'YYYY-MM-DD_uid': [ {t,by,items:[{pid,n,p,c,q}],total} ] }
 * Output:  products / productCosts / sales / saleCosts  ready to be written to shops/{shop}/...
 * Stock rule (same as the legacy app's stockMap): qty = base - sum(sold since product.since), never below 0.
 */
(function (root) {
  function transform(legacy) {
    const warnings = [], skipped = [];
    const prods = Array.isArray(legacy.products) ? legacy.products : [];
    const days = legacy.days || {};
    const pm = {};
    prods.forEach(p => { pm[p.id] = p; });

    const sold = {};              // pid -> units sold since product.since
    const sales = [];
    let oldTotal = 0, newTotal = 0, items = 0;

    Object.keys(days).sort().forEach(key => {
      const i = key.indexOf('_');
      const date = i > 0 ? key.slice(0, i) : key, uid = i > 0 ? key.slice(i + 1) : 'unknown';
      const list = Array.isArray(days[key]) ? days[key] : [];
      list.forEach((v, idx) => {
        const id = 'L_' + date + '_' + uid + '_' + idx;
        if (!v || !Array.isArray(v.items) || !v.items.length || !(+v.t > 0)) { skipped.push({ id, reason: 'invalid invoice' }); return; }
        const byPid = {}, its = [], costs = {}; let total = 0, ok = true;
        v.items.forEach((x, n) => {
          const pid = x.pid || ('unk' + n);
          if (!(x.q > 0) || !(x.p >= 0)) { ok = false; return; }
          if (byPid[pid]) { byPid[pid].q += x.q; }
          else { byPid[pid] = { pid, n: String(x.n || (pm[pid] && pm[pid].name) || '?'), p: +x.p, q: +x.q }; its.push(byPid[pid]); }
          costs[pid] = +x.c || 0;
          total += x.p * x.q;
        });
        if (!ok) { skipped.push({ id, reason: 'invalid item' }); return; }
        const legacyTotal = +v.total;
        if (Math.abs(legacyTotal - total) > 0.01) warnings.push({ id, msg: 'invoice total differs from items sum: ' + legacyTotal + ' vs ' + total });
        oldTotal += legacyTotal; newTotal += total;
        its.forEach(l => {
          items += 1;
          const p = pm[l.pid];
          if (p && v.t >= (p.since || 0)) sold[l.pid] = (sold[l.pid] || 0) + l.q;
        });
        sales.push({ id, doc: { t: +v.t, uid: 'legacy:' + uid, by: String(v.by || '-'), items: its, n: its.length, total, legacy: true }, costs: { items: costs } });
      });
    });

    const products = prods.map(p => {
      const raw = (+p.base || 0) - (sold[p.id] || 0);
      if (raw < 0) warnings.push({ id: p.id, msg: 'negative stock clamped to 0 (' + raw + ') for ' + p.name });
      return {
        id: p.id,
        doc: { name: String(p.name), code: p.code ? String(p.code) : '', price: +p.price || 0, qty: Math.max(0, Math.floor(raw)), active: true },
        costDoc: { history: [{ from: 0, cost: +p.cost || 0 }] },
      };
    });

    return {
      products, sales,
      report: { products: products.length, sales: sales.length, saleItems: items, skipped, warnings,
        legacyTotal: Math.round(oldTotal * 100) / 100, migratedTotal: Math.round(newTotal * 100) / 100 },
    };
  }
  const api = { transform };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Transform = api;
})(typeof self !== 'undefined' ? self : this);
