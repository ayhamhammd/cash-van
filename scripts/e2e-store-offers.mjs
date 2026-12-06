#!/usr/bin/env node
/**
 * Offers on store-app orders (docs/SPEC-store-app.md §8), against a running VanFlow:
 * the store's own offer (sent as the line discount) and a VanFlow salesman offer, in
 * each of the three modes, on a new order, an edit, and a sale made from the cart.
 *
 * Needs an ACTIVE VanFlow offer of 10% on item 100 (ITEM_QTY_REWARD /
 * ITEM_PERCENT_DISCOUNT, minQty 1) and customer 188 activated, with a van holding item 100.
 * Restores the offers mode at the end. Env: VF (default http://localhost:3100/api/v1),
 * KEY (store integration key), VF_USER / VF_PASS (default admin / admin1234 — local only).
 *
 *   KEY=… node scripts/e2e-store-offers.mjs
 */
const VF = process.env.VF || 'http://localhost:3100/api/v1', KEY = process.env.KEY;
const tok = (await (await fetch(`${VF}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userNumber: process.env.VF_USER || 'admin', password: process.env.VF_PASS || 'admin1234' }) })).json()).data.accessToken;
const call = async (m, p, b, store) => { const r = await fetch(VF + p, { method: m, headers: { 'content-type': 'application/json', ...(store ? { 'x-integration-key': KEY } : { authorization: `Bearer ${tok}` }) }, body: b ? JSON.stringify(b) : undefined }); const j = await r.json(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${JSON.stringify(j).slice(0, 300)}`); return j.data ?? j; };
const run = `ot-${Date.now().toString(36)}`; let n = 0; const res = [];
const check = (name, cond, detail) => { res.push(cond); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}  — ${detail}`); };
// The store's own offer: 0.100 off each piece of item 100 (what 7store sends as the line discount).
const line100 = (q) => ({ erpSkuId: 'aee7e6cb-9140-4b03-9462-4ca97d49cc58', skuCode: '100', name: 'واكس فريز 100 غم', quantity: q, unitPrice: 0.75, discount: +(0.1 * q).toFixed(3) });
const line101 = (q) => ({ erpSkuId: '36aa22ca-8f68-41d4-8c74-7d62d94b3033', skuCode: '101', name: 'واكس فريز كبير', quantity: q, unitPrice: 1.25, discount: 0 });
async function order(lines) { n++; const id = `${run}-${n}`; const r = await call('POST', '/integration/store/orders', { storeOrderId: id, storeOrderNumber: id, customerNumber: '188', lines }, true); const l = await call('GET', `/store-orders?q=${id}`); return { id: l.items[0].id, sid: id, voucher: r.voucherNumber }; }
const d = (id) => call('GET', `/store-orders/${id}`);
const L = (det, sku) => det.lines.find((x) => x.itemNumber === sku && !x.free);
const before = (await call('GET', '/settings/store-app')).offersMode;
try {
  // 3 × item 100: gross 2.250 · store offer 0.300 · VanFlow offer 10% = 0.225
  for (const [mode, expect, why] of [
    ['store', 0.3, 'store offer only, VanFlow offer stays off'],
    ['vanflow', 0.225, 'store offer dropped, VanFlow 10% applied'],
    ['both', 0.525, 'store 0.300 + VanFlow 0.225 stacked'],
  ]) {
    await call('PATCH', '/settings/store-app', { offersMode: mode });
    const o = await order([line100(3), line101(1)]);
    const x = await d(o.id); const a = L(x, '100'); const b = L(x, '101');
    check(`[${mode}] item 100 discount = ${expect.toFixed(3)}`, Math.abs(Number(a.discount) - expect) < 0.0005, `${a.discount} (${why}); store share ${a.storeDiscount}`);
    check(`[${mode}] item 101 (no offer anywhere) untouched`, Number(b.discount) === 0, `discount ${b.discount}`);
    check(`[${mode}] the customer's app is told only when VanFlow's offers priced it`, (mode === 'store') === !x.storeUpdate?.reason, `push reason ${x.storeUpdate?.reason ?? '—'}`);
  }
  // Edit under 'both': 5 × item 100 → store 0.500 + VanFlow 10% of 3.750 = 0.375
  await call('PATCH', '/settings/store-app', { offersMode: 'both' });
  const e = await order([line100(3)]);
  const ed = await call('PUT', `/store-orders/${e.id}/lines`, { lines: [{ itemNumber: '100', quantity: 5 }] });
  check('[both] edit re-applies both offers on the new quantity', Math.abs(Number(L(ed, '100').discount) - 0.875) < 0.0005, `${L(ed, '100').discount} = store 0.500 + VanFlow 0.375`);
  // Cart sale from a store order: the phone sends the store's share; the server adds VanFlow's per mode.
  for (const [mode, expect] of [['store', 0.3], ['vanflow', 0.225]]) {
    await call('PATCH', '/settings/store-app', { offersMode: mode });
    const o = await order([line100(3)]);
    const det = await d(o.id); const v = await call('GET', `/vouchers/${det.voucherId}`);
    const van = v.transactions.find((t) => t.storeNumber)?.storeNumber;
    const share = L(det, '100').storeDiscount;
    const sale = await call('POST', '/vouchers', { transKind: 'SALE', userCode: v.userCode, customerNumber: '188', referenceVoucherNumber: o.voucher, isPosted: true, transactions: [{ itemNumber: '100', itemName: 'x', itemQty: '3', unitPrice: '0.750', discountValue: share, storeNumber: van }], payments: [{ paymentType: 'CASH', amount: '0' }] });
    const s = await call('GET', `/vouchers/${sale.id}`);
    const sd = s.transactions.find((t) => t.itemNumber === '100');
    check(`[${mode}] cart sale: item 100 discount = ${expect.toFixed(3)}`, Math.abs(Number(sd.discountValue) - expect) < 0.0005, `${sd.discountValue} (phone sent store share ${share})`);
  }
} finally { await call('PATCH', '/settings/store-app', { offersMode: before }); }
console.log(`\n${res.filter(Boolean).length}/${res.length} passed`);
