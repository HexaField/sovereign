### What

Placing an order now reserves its stock in a `ReservationLedger` before anything leaves the shelf, and releases the reservation when the order is done or fails. `formatReceipt` moves to its own file.

### Why

`placeOrder` checked each line against the shelf on its own. Two lines for the same item could both pass the check and then take more than the shelf holds.

### How

#### Mental model shifts

- Before: stock was either on the shelf or gone. Now: it can also be promised to an order that is still being placed.
- Before: callers asked `hasStock` and then took the items. Now: they ask the ledger to reserve, and the check and the hold are one step.

#### Change map

One idea: the ledger owns the question "can this order have this item?", and the shelf only counts what is on it.

**1. Reservation ledger (≈ +50 / −0)**

- `src/stock/ledger.ts`: `ReservationLedger` holds counts per order. `available` is the shelf count less every hold, `reserve` refuses more than that, and `release` drops an order's holds.
- `src/stock/ledger.test.ts`: a held item is refused to a second order, and a release frees it.

**2. Checkout goes through the ledger (≈ +10 / −12)**

- `src/orders/checkout.ts`: `placeOrder` takes the ledger as a third argument, reserves every line before it takes any, and releases on both paths.
- `src/stock/shelf.ts`: `hasStock` is gone, because the ledger answers it now.
- `src/stock/shelf.ts`: `restock` rejects a count of zero or less.

**3. Receipt in its own file (≈ +10 / −2)**

- `src/orders/receipt.ts`: `formatReceipt` moves here unchanged.
- `src/index.ts`, `README.md`: export the ledger and the new receipt path, drop `hasStock`, and say how an order holds stock.

<!-- change-map v1
s1: src/stock/ledger.ts#ReservationLedger src/stock/ledger.ts#ReservationLedger.held
s2: src/stock/ledger.ts#ReservationLedger.reserve src/stock/shelf.ts#hasStock
1.1: src/stock/ledger.ts
1.2: src/stock/ledger.test.ts
2.1: src/orders/checkout.ts
2.2: src/stock/shelf.ts
2.3: src/stock/shelf.ts#restock
3.1: src/orders/receipt.ts
3.2: src/index.ts README.md
-->
