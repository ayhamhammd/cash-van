# The customers' store app (7StorePlace) connected to VanFlow

Status: phases 1–3 (backend, dashboard, phone; offers, editing, selling from the cart) — 2026-12-06.

## 1. What it does

VanFlow and the store app (7StorePlace) work on the same ERP. The connection makes an ERP customer
that VanFlow already serves the **same** customer in the app, with **their own salesman**:

1. **Activation, from VanFlow.** On a customer's page the office presses *Activate store app*,
   enters the phone (and optionally a password). VanFlow asks the store to create — or update —
   the app account **on that ERP customer**. The store never creates a separate `WEB-…` ERP
   customer for it. A generated password is shown to the office once.
2. **The customer picks their salesman, in the app.** The app lists VanFlow's salesmen; the
   choice is VanFlow's ordinary reassignment (`CustomersService.reassign`): both vans are told,
   the ERP customer's salesman follows through the outbox, and the chosen salesman is notified.
3. **Orders go to that salesman.** An order an activated customer places in the app is forwarded
   to VanFlow and becomes a **draft ORDER voucher** owned by the salesman, lines on his van, at
   the store's prices (VanFlow's offers are not applied again). The salesman and the office are
   notified; the dashboard's **Store orders** page lists it. The store does **not** push its own
   ERP invoice for such orders — VanFlow's ORDER flow is the one that reaches the ERP.
4. **Status flows back.** The store polls VanFlow for its open orders and moves them in the app.

Behind **Settings → Program features → Store app** (`app_settings.store_app_enabled`, off by default).

## 2. Connection and key

- VanFlow: `PATCH /api/v1/settings/store-app {enabled?, baseUrl?, newKey?}` (admin). `newKey: true`
  issues a key `vfs_…`, returned **once**; only its last four characters are kept visible.
  The key is sealed like the ERP key (VanFlow both checks and sends it).
- The store: its admin pastes VanFlow's address and that key.
- Both directions send the key in the header **`x-integration-key`**.
- `POST /api/v1/settings/store-app/test` (admin) calls the store's ping.

VanFlow wraps every response as `{ success: true, data: … }`; errors are
`{ statusCode, message, code?, … }`.

## 3. VanFlow → store (the store implements these)

All with `x-integration-key`; JSON bodies; store errors `{ statusCode, message }` (one localized string).

| Call | Body | Answer |
|---|---|---|
| `GET /integration/vanflow/ping` | – | `{ ok: true, storeName }` |
| `POST /integration/vanflow/customers/activate` | `{ customerNumber, erpCustomerId, erpCustomerCode, name, phone, password?, salesman: {code,name,phone}\|null }` | `{ userId, created, temporaryPassword? }` |
| `POST /integration/vanflow/customers/deactivate` | `{ customerNumber }` | `{ ok: true }` |

Activate: find the user by `customerNumber` link, else by phone, else create. Set the ERP refs,
the VanFlow customer number, the phone and the password (generate when none, return it once),
bump `tokenVersion`. Deactivate: unlink (the account may stay, but stops being routed to VanFlow).

## 4. Store → VanFlow (`/api/v1/integration/store/*`, VanFlow implements)

| Call | Body | Answer (`data`) |
|---|---|---|
| `GET ping` | – | `{ ok, companyName, companyNameEn }` |
| `GET salesmen` | – | `{ items: [{ code, name, nameEn, phone }] }` — active, not frozen, selling, with a code and a login |
| `GET customers/:customerNumber` | – | `{ customerNumber, name, salesman \| null }` (404 `CUSTOMER_NOT_ON_APP` if not activated) |
| `PUT customers/:customerNumber/salesman` | `{ salesmanCode }` | `{ salesman }` |
| `POST orders` | `{ storeOrderId, storeOrderNumber, customerNumber, note?, address?, total?, lines: [{ erpSkuId, skuCode, name, quantity, unitPrice, discount? }] }` | `{ storeOrderId, voucherNumber, status }` — idempotent on `storeOrderId` |
| `GET orders/status?ids=a,b` | – | `{ items: [{ storeOrderId, voucherNumber, status, reason, salesman }] }` (≤ 200 ids) |
| `POST orders/:storeOrderId/cancel` | `{ reason? }` | `{ status }` — only while `RECEIVED` (409 `ORDER_ALREADY_CONFIRMED` after) |

Lines: `quantity` is in the SKU's own unit; `unitPrice` the ERP list price of that unit;
`discount` the whole line's discount (store offers), all JOD major. VanFlow resolves the SKU
through `erp_id_map (entity 'item')`; a non-base SKU becomes the item's unit row
(`item_units.erp_sku_code`). An unknown SKU → 400 `UNKNOWN_ITEM`. No salesman → 409 `NO_SALESMAN`.

### Status (read from the ORDER voucher, never stored)

| VanFlow | Meaning | Store order status |
|---|---|---|
| `RECEIVED` | draft, waiting for the salesman/office | `pending` |
| `CONFIRMED` | posted: stock reserved on the van, the salesman will deliver | `sent` |
| `DELIVERED` | fulfilled: turned into a sale, or invoiced in the ERP | `received` |
| `CANCELLED` | cancelled (customer or office), or the draft was deleted | `cancelled` |

## 5. Dashboard

- **Customer page → Activate store app** (admin/manager): `POST /customers/:id/store-app/activate
  {phone, password?}` → `{activatedAt, phone, temporaryPassword, created}`; `…/deactivate`.
  The customer carries `storeAppActivatedAt`, `storeAppPhone`.
- **Store orders** page: `GET /store-orders?status&repId&q&from&to&limit&offset` →
  `{items, total, counts}` (rep-scoped); `POST /store-orders/:id/confirm` posts the ORDER;
  `POST /store-orders/:id/cancel {reason?}` cancels an unconfirmed one (deletes its draft).
  Delivering = the existing *Convert to sale* on the ORDER, or the ERP invoicing it.
- Realtime: `store-order.created`, `store-order.changed` (scoped like approvals); notification
  kinds `store-order.created`, `store-app.customer-picked`.

## 6. The salesman's phone (phase 2)

FlowVan's **Store orders** screen: the salesman's own orders (`GET /store-orders`, rep-scoped),
one order with its lines and the customer's phone (`GET /store-orders/:id`), confirm, cancel, and
**deliver** — `POST /store-orders/:id/deliver {paymentType: CASH|CREDIT}`: the confirmed ORDER
becomes his SALE (same lines and prices, `referenceVoucherNumber` = the order), then the order is
fulfilled. `store-order.created` / `.changed` also reach his phone (`emitToRep`), which rings.

Fulfilling an order that a SALE already references only releases its reservation: the SALE took the
goods off the van. (Before, the dashboard's *Convert to sale* took them off twice.)

## 8. Offers, editing, selling from the cart (phase 3)

**Whose offers.** `app_settings.store_offers_mode` (`PATCH /settings/store-app {offersMode}`, Settings →
Program features → Store app → *Store order offers*):

| Mode | A store order's lines |
|---|---|
| `store` (default) | the store's prices and discounts, as the customer saw them; VanFlow's offers stay off |
| `vanflow` | the store's discounts dropped; VanFlow's offers price it (`vouchers.create {fromStore, storeOffers}`) |
| `both` | the store's discounts kept, VanFlow's offers added on top (they add to the line discount) |

When VanFlow's offers change an order, its lines go back to the store (below), so the customer's app shows
the price they will pay. A SALE made from a store order follows the same mode (`storeOrderSaleSkipsOffers`).

**Editing** — `PUT /store-orders/:id/lines {lines: [{itemNumber, itemUnitId?, quantity}]}`, only while
`RECEIVED`. VanFlow rebuilds the draft ORDER from the new lines (same salesman, van, note; every create rule
again) and deletes the old draft. A SKU the customer ordered keeps the store's price and its per-unit store
discount (scaled to the new quantity); a SKU the salesman added takes VanFlow's price. Gift lines are never
sent — offers recompute them. `store_orders.edited_at / edit_count`.

**Selling from the cart.** FlowVan opens the order in the SALE screen's cart (*Open in cart and sell*), or
for an edit (*Edit order*). The cart starts from each line's store price and `storeDiscount` (the store's
share only — VanFlow's offers are evaluated again in the cart and on the server). The SALE carries
`referenceVoucherNumber` = the order's voucher; when it posts (`erp.voucher.posted`) the order is completed:
a waiting order's draft is dropped (it reserved nothing, never reached the ERP), a confirmed one is
fulfilled (hold released — the SALE took the goods). `store_orders.sale_voucher_number` marks it
`DELIVERED`. The one-tap deliver goes through the same step.

**Lines back to the store.** On an edit, VanFlow offers, or a delivery, VanFlow calls

| Call | Body |
|---|---|
| `POST /integration/vanflow/orders/:storeOrderId/lines` (store) | `{ reason: offers\|edited\|delivered, voucherNumber, lines: [{ erpSkuId, skuCode, name, quantity, unitPrice, discount, free }], invoiceDiscount, total }` |

The store replaces the order's items and totals with VanFlow's (no re-pricing; its own fees stay) and adds
a history line the customer sees. Queued in `store_orders.push_*`, tried at once and every minute after
(at most 30 tries); the order detail shows `storeUpdate {pending, reason, error, pushedAt}`.

The detail answer adds `editable`, `offersMode`, `editCount`, and per line `itemUnitId`, `unitCode`,
`free`, `storeDiscount`.

## 10. Customers who signed up in the app on their own

A store account that VanFlow never activated still reaches a salesman:

1. **Same phone = same customer.** The store asks `POST /integration/store/customers/claim
   {phone}` with the account's (verified) phone. Exactly one active customer with that phone — or
   whose app was activated with it — is that customer: VanFlow switches it on for the store app and
   answers `{customerNumber, erpCustomerId, erpCustomerCode, name, salesman|null}`; the store links the
   account as if VanFlow had activated it. None, or several sharing the phone → 404
   (`NO_CUSTOMER_WITH_PHONE` / `PHONE_AMBIGUOUS`). Phones compare as digits without +962/00962/0.
2. **Otherwise the customer picks a salesman** → `PUT /integration/store/app-customers/:storeUserId
   {name, phone, address?, city?, latitude?, longitude?, salesmanCode}` → `{appCustomerId,
   customerNumber|null, salesman}`. VanFlow keeps a `store_app_customers` row and tells the salesman
   (and managers): kind `store-app.app-customer`. A non-null `customerNumber` means he already created
   them — the store links the account to it.
3. **Their orders** — `POST orders` with `storeUserId` instead of `customerNumber`: a draft ORDER for
   the picked salesman under the shared customer **`STORE-APP` "عميل المتجر"** (created on first use,
   like any customer, so the ERP gets it), the app customer's name and phone in the notes, and
   `store_orders.app_customer_id` set. Lists and details show "عميل التطبيق – name" with the app's
   phone, address and location.
4. **The salesman creates them** — `GET /store-app-customers?status=pending|converted|all` (rep-scoped),
   `POST /store-app-customers/:id/convert {name?, phone?, address?, areaId?}` (`canAddCustomer`): a real
   customer prefilled from the app (name, phone, address, city, location), owned by the picked
   salesman, mirrored to the ERP like any new customer; then VanFlow calls the store's
   `customers/activate` to link the account (on failure the store links it at its next claim). Later
   orders go under that customer. Orders already placed stay under "عميل المتجر".

## 9. Not built

- Price differences: the store's price is taken as given; VanFlow does not re-price.

## 11. Customers without an account: salesman per order, walk-ins, suggestions

Most people who order from the store app once never order again. Creating a
VanFlow (and ERP) customer for each of them would bury the customer list, so:

- **The salesman per order.** When the store switches on "the customer picks
  the salesman for each order" (store admin → VanFlow), checkout asks which
  salesman this order is for (defaulting to the last one picked). The store
  sends `salesmanCode` with the order: it overrides the customer's own salesman
  **for that order only**; nobody is reassigned. An app customer's first order
  also carries `appCustomer {name, phone, address, city, latitude, longitude}`,
  so it can introduce them without a separate "pick my salesman" step.
- **One walk-in per salesman.** Orders of app customers without an account go
  under the salesman's own "عميل المتجر – <salesman>" (number
  `STORE-APP-<rep code>`, created on first use, owned by him). The old shared
  `STORE-APP` stays for orders already made under it.
- **Cash only.** No account, no credit: delivering such an order on account is
  refused (`APP_CUSTOMER_CASH_ONLY`); the order detail says `cashOnly: true`
  and the phone offers cash only.
- **Suggest, don't create.** When an app customer orders N times within D days,
  or their orders in that window reach T JOD (settings → store connection;
  defaults 3 / 30 / 100, a rule at 0 is off), their salesman is told once and
  they are marked "suggested" in his App customers list. He still decides, with
  «إنشاء كعميل».

## 12. Delivery location (GPS)

The store app takes the phone's position on the order **confirmation** screen and
sends it with the order as `deliveryLatitude` / `deliveryLongitude`
(`POST /integration/store/orders`). VanFlow keeps it on the order
(`store_orders.delivery_latitude/longitude`) — only whole and on the map: half a
point, or the `0,0` of an unset GPS, is dropped.

- `GET /store-orders/:id` returns it as `deliveryLocation: { latitude, longitude } | null`;
  the list returns `deliveryLatitude` / `deliveryLongitude`.
- The salesman navigates to `deliveryLocation` first; the customer's own location
  (`customer.latitude/longitude`) is the fallback — for a walk-in or an app
  customer it means nothing.
- Phones must give a point to place an order; the desktop build (no GPS) sends none.

## 13. Special prices in the app, and "the app order first"

**Special prices.** `GET /integration/store/customers/:customerNumber/prices` (store key) returns a linked
customer's special prices — `{ taxBasis, items: [{ skuCode, erpSkuId, unitPrice, source }] }`, JOD on the
organisation's basis: their `customer_prices` rows (per unit SKU) first, then their price list's quantity-1 tier
valid today (per item = base unit). The store shows these instead of the list price and adds 7Software's
percentage on top; the order comes back with those prices and VanFlow keeps them unchanged (§4) on the ORDER,
the SALE and the ERP invoice.

**The app order first.** `GET /store-orders/open` (user JWT, scoped like the list) returns the open orders
(RECEIVED / CONFIRMED) with `customerId` / `customerNumber`. The salesman app keeps it for offline use and
refuses a new SALE to a customer who has one: the salesman opens the order and sells it from the cart first
(that SALE carries the order's voucher as its reference).
