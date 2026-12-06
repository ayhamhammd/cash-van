#!/usr/bin/env node
/**
 * End-to-end test of the store app ↔ VanFlow link (docs/SPEC-store-app.md),
 * run against a real VanFlow server — local or a dev server. It plays the
 * store (the integration key) and the office/salesman (a VanFlow login):
 *
 *   1. ping                         store → VanFlow
 *   2. offers modes                 store | vanflow | both, each on a fresh order
 *   3. edit a waiting order         new quantity + an added item, store discount scaled
 *   4. customer cancels             a waiting order
 *   5. confirm + one-tap deliver    → SALE, order DELIVERED
 *   6. sell from the cart           SALE referencing a WAITING order → order DELIVERED, draft dropped
 *   7. sell from the cart, changed  SALE referencing a CONFIRMED order with other lines
 *   8. statuses                     what the store polls
 *   9. push-back to the store       every changed order reports storeUpdate (pushed or the store's error)
 *
 * It creates real orders and sales on that server. Use a test customer.
 *
 * Environment:
 *   VF_URL           VanFlow API base           (default http://localhost:3100/api/v1)
 *   VF_USER, VF_PASS a VanFlow admin login      (or VF_TOKEN)
 *   STORE_KEY        the store integration key  (Settings → Program features → Store app)
 *   CUSTOMER         an activated customer's number, with a salesman who has a login
 *   SKUS             JSON: [{"skuCode":"161","erpSkuId":"…","name":"…","unitPrice":1.25,"discount":0.25}, …]
 *                    at least 2; the first two are ordered, the third (if any) is the one an edit adds
 *   PUSH_WAIT_MS     how long to wait for the store push before reading it (default 4000)
 *
 *   node scripts/e2e-store-app.mjs
 */

const VF = (process.env.VF_URL || 'http://localhost:3100/api/v1').replace(/\/+$/, '');
const KEY = process.env.STORE_KEY || '';
const CUSTOMER = process.env.CUSTOMER || '';
const SKUS = JSON.parse(process.env.SKUS || '[]');
const PUSH_WAIT_MS = Number(process.env.PUSH_WAIT_MS || 4000);
const RUN = `e2e-${Date.now().toString(36)}`;

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return !!cond;
};
const step = (t) => console.log(`\n▶ ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (v) => Math.round(Number(v || 0) * 1000) / 1000;

let token = process.env.VF_TOKEN || '';

async function call(method, path, body, { store = false, expect } = {}) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (store) headers['x-integration-key'] = KEY;
  else if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${VF}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (expect !== undefined ? res.status !== expect : !res.ok) {
    const msg = json && typeof json === 'object' ? JSON.stringify(json).slice(0, 400) : String(text).slice(0, 400);
    throw new Error(`${method} ${path} → ${res.status} ${msg}`);
  }
  return json && typeof json === 'object' && 'data' in json ? json.data : json;
}

const storeLine = (s, quantity) => ({
  erpSkuId: s.erpSkuId || s.skuCode,
  skuCode: s.skuCode,
  name: s.name || s.skuCode,
  quantity,
  unitPrice: Number(s.unitPrice),
  discount: n((Number(s.discount) || 0) * quantity),
});

let seq = 0;
async function placeOrder(lines, label) {
  seq++;
  const storeOrderId = `${RUN}-${seq}`;
  const res = await call('POST', '/integration/store/orders', {
    storeOrderId,
    storeOrderNumber: `${RUN}-${seq}`,
    customerNumber: CUSTOMER,
    note: `E2E ${label}`,
    total: lines.reduce((a, l) => a + l.quantity * l.unitPrice - l.discount, 0),
    lines,
  }, { store: true });
  const list = await call('GET', `/store-orders?q=${encodeURIComponent(`${RUN}-${seq}`)}&limit=5`);
  const row = (list.items || []).find((i) => i.storeOrderId === storeOrderId);
  if (!row) throw new Error(`order ${storeOrderId} not in /store-orders`);
  return { storeOrderId, id: row.id, voucherNumber: res.voucherNumber, status: res.status };
}
const detail = (id) => call('GET', `/store-orders/${id}`);
const lineOf = (d, sku) => d.lines.find((l) => !l.free && (l.itemNumber === sku || l.unitCode === sku));

async function main() {
  if (!KEY || !CUSTOMER || SKUS.length < 2) {
    console.error('Set STORE_KEY, CUSTOMER and SKUS (≥ 2). See the header of this file.');
    process.exit(2);
  }
  console.log(`VanFlow ${VF} · customer ${CUSTOMER} · run ${RUN}`);
  if (!token) {
    const login = await call('POST', '/auth/login', { userNumber: process.env.VF_USER, password: process.env.VF_PASS });
    token = login.accessToken;
  }
  const [a, b, c] = SKUS;
  const original = await call('GET', '/settings/store-app');
  const changed = [];

  try {
    step('1. ping (store → VanFlow)');
    const ping = await call('GET', '/integration/store/ping', undefined, { store: true });
    ok('the store reaches VanFlow with its key', ping.ok === true, ping.companyName || '');
    const customer = await call('GET', `/integration/store/customers/${encodeURIComponent(CUSTOMER)}`, undefined, { store: true });
    ok('the customer is on the app with a salesman', !!customer.salesman, customer.salesman?.name || 'no salesman');

    step('2. whose offers price a store order');
    for (const mode of ['store', 'vanflow', 'both']) {
      await call('PATCH', '/settings/store-app', { offersMode: mode });
      const o = await placeOrder([storeLine(a, 4), storeLine(b, 1)], `offers ${mode}`);
      changed.push(o);
      const d = await detail(o.id);
      const la = lineOf(d, a.skuCode);
      const storeDisc = n((Number(a.discount) || 0) * 4);
      ok(`[${mode}] order became a waiting ORDER voucher`, d.status === 'RECEIVED' && !!d.voucherNumber, d.voucherNumber);
      ok(`[${mode}] detail reports the mode`, d.offersMode === mode);
      if (mode === 'store') ok('[store] line keeps exactly the store discount', la && n(la.discount) === storeDisc, `${la?.discount} vs ${storeDisc}`);
      if (mode === 'vanflow') ok("[vanflow] the store's share is dropped", la && n(la.storeDiscount) === 0, `storeDiscount ${la?.storeDiscount}, discount ${la?.discount}`);
      if (mode === 'both') ok('[both] line keeps at least the store discount', la && n(la.discount) >= storeDisc, `${la?.discount} ≥ ${storeDisc}`);
    }
    await call('PATCH', '/settings/store-app', { offersMode: 'both' });

    step('3. the salesman edits a waiting order');
    const e = await placeOrder([storeLine(a, 4), storeLine(b, 2)], 'edit');
    changed.push(e);
    const before = await detail(e.id);
    const editLines = [
      { itemNumber: lineOf(before, a.skuCode)?.itemNumber ?? a.skuCode, quantity: 6 },
      ...(c ? [{ itemNumber: c.skuCode, quantity: 1 }] : []),
    ];
    const after = await call('PUT', `/store-orders/${e.id}/lines`, { lines: editLines });
    const ea = lineOf(after, a.skuCode);
    ok('edit rebuilt the order (new draft voucher)', after.voucherNumber && after.voucherNumber !== before.voucherNumber, `${before.voucherNumber} → ${after.voucherNumber}`);
    ok('edited quantity is in', ea && n(ea.quantity) === 6, ea?.quantity);
    ok("store discount scaled to the new quantity", ea && n(ea.storeDiscount) === n((Number(a.discount) || 0) * 6), ea?.storeDiscount);
    ok('the removed item is gone', !lineOf(after, b.skuCode));
    if (c) ok('the added item is in, at VanFlow’s price', !!lineOf(after, c.skuCode));
    ok('edit counted, still waiting', after.editCount === 1 && after.status === 'RECEIVED');

    step('4. the customer cancels a waiting order');
    const x = await placeOrder([storeLine(a, 1)], 'cancel');
    const cancelled = await call('POST', `/integration/store/orders/${x.storeOrderId}/cancel`, { reason: 'E2E' }, { store: true });
    ok('cancelled from the app', cancelled.status === 'CANCELLED');

    step('5. confirm, then one-tap deliver');
    const dlv = await placeOrder([storeLine(a, 2)], 'deliver');
    changed.push(dlv);
    await call('POST', `/store-orders/${dlv.id}/confirm`);
    ok('confirmed', (await detail(dlv.id)).status === 'CONFIRMED');
    const delivered = await call('POST', `/store-orders/${dlv.id}/deliver`, { paymentType: 'CASH' });
    ok('delivered → a SALE', delivered.status === 'DELIVERED' && !!delivered.saleVoucherNumber, delivered.saleVoucherNumber);

    step('6. sell from the cart — a waiting order');
    const cw = await placeOrder([storeLine(a, 3)], 'cart waiting');
    changed.push(cw);
    const cwd = await detail(cw.id);
    const owner = await call('GET', `/vouchers/${cwd.voucherId}`);
    // The phone's sale draws on the salesman's van — the store the order's lines name.
    const van = (owner.transactions || []).find((t) => t.storeNumber)?.storeNumber;
    const saleLines = cwd.lines.filter((l) => !l.free).map((l) => ({
      itemNumber: l.itemNumber, itemName: l.itemName, itemQty: l.quantity, unitPrice: l.unitPrice,
      discountValue: l.storeDiscount, ...(van ? { storeNumber: van } : {}), ...(l.itemUnitId ? { itemUnitId: l.itemUnitId } : {}),
    }));
    const sale1 = await call('POST', '/vouchers', {
      transKind: 'SALE', userCode: owner.userCode, customerNumber: CUSTOMER,
      referenceVoucherNumber: cw.voucherNumber, isPosted: true, transactions: saleLines,
      payments: [{ paymentType: 'CREDIT', amount: '0' }],
    });
    await sleep(1500);
    const cwAfter = await detail(cw.id);
    ok('the sale closed the waiting order', cwAfter.status === 'DELIVERED', `${cwAfter.status} · sale ${sale1.voucherNumber}`);
    ok('the order names the sale', cwAfter.saleVoucherNumber === sale1.voucherNumber);

    step('7. sell from the cart — a confirmed order, other quantities');
    const cc = await placeOrder([storeLine(a, 2), storeLine(b, 1)], 'cart confirmed');
    changed.push(cc);
    await call('POST', `/store-orders/${cc.id}/confirm`);
    const ccd = await detail(cc.id);
    const one = ccd.lines.find((l) => !l.free);
    const sale2 = await call('POST', '/vouchers', {
      transKind: 'SALE', userCode: owner.userCode, customerNumber: CUSTOMER,
      referenceVoucherNumber: cc.voucherNumber, isPosted: true,
      transactions: [{ itemNumber: one.itemNumber, itemName: one.itemName, itemQty: '5', unitPrice: one.unitPrice, discountValue: '0', ...(van ? { storeNumber: van } : {}) }],
      payments: [{ paymentType: 'CREDIT', amount: '0' }],
    });
    await sleep(1500);
    const ccAfter = await detail(cc.id);
    ok('the changed sale closed the confirmed order', ccAfter.status === 'DELIVERED', `${ccAfter.status} · sale ${sale2.voucherNumber}`);

    step('8. statuses the store polls');
    const st = await call('GET', `/integration/store/orders/status?ids=${[e, x, dlv, cw, cc].map((o) => o.storeOrderId).join(',')}`, undefined, { store: true });
    const by = Object.fromEntries((st.items || []).map((i) => [i.storeOrderId, i.status]));
    ok('waiting / cancelled / delivered as expected',
      by[e.storeOrderId] === 'RECEIVED' && by[x.storeOrderId] === 'CANCELLED' && by[dlv.storeOrderId] === 'DELIVERED' && by[cw.storeOrderId] === 'DELIVERED' && by[cc.storeOrderId] === 'DELIVERED',
      JSON.stringify(by));

    step('9. changed lines pushed back to the store');
    await sleep(PUSH_WAIT_MS);
    for (const o of [e, cw, cc]) {
      const d = await detail(o.id);
      const u = d.storeUpdate || {};
      ok(`order ${o.storeOrderId}: store took the new lines`, u.pending === false && !!u.pushedAt, u.error ? `store said: ${u.error}` : `reason ${u.reason}`);
    }
  } finally {
    await call('PATCH', '/settings/store-app', { offersMode: original.offersMode || 'store' }).catch(() => undefined);
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? ` · ${failed.length} failed` : ''}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(`\nERROR ${e.message}`);
  process.exit(1);
});
