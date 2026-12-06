# The customers' store app (7StorePlace) connected to VanFlow

Status: phase 1 (backend + dashboard) — 2026-12-06.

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

## 7. Not built

- Price differences: the store's price is taken as given; VanFlow does not re-price.
