# @pimacore/inventory

Stock by location, valued at moving-average or FIFO cost, with every move posted to the ledger in the same transaction.

## Install

```bash
pnpm add @pimacore/inventory
```

Apps normally install `pimacore`, which re-exports `inventory()`. Install `@pimacore/inventory` on its own for a library or pack that needs its types or its internal `inventoryApi`.

## Quick start

Receive ten routers, sell four, and read what is left. The example turns off `fromDocuments`, so it does not need invoices; leave it on to move stock with invoices and bills.

```ts
import { DatabaseSync } from 'node:sqlite'
import {
  catalog,
  createErp,
  ctx,
  inventory,
  ledger,
  Money,
  nodeSqliteExecutor,
  settings,
} from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger(), catalog(), settings(), inventory({ fromDocuments: false })],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

// Stock moves post to the ledger, so the accounts must exist.
const account = (code: string, name: string, type: 'asset' | 'expense') =>
  erp.ledger.createAccount(me, {
    code,
    name,
    type,
    normalBalance: 'debit',
    currency: 'UGX',
  })
const stockOnHand = await account('1300', 'Stock on hand', 'asset')
const costOfSales = await account('5000', 'Cost of sales', 'expense')
const stockLosses = await account('5100', 'Stock losses and gains', 'expense')
const purchases = await account('5200', 'Purchases', 'expense')
await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.settings.set(me, 'inventory.asset_account_id', stockOnHand.id)
await erp.settings.set(me, 'inventory.cogs_account_id', costOfSales.id)
await erp.settings.set(me, 'inventory.adjustment_account_id', stockLosses.id)
await erp.settings.set(me, 'inventory.purchases_account_id', purchases.id)

const store = await erp.inventory.createLocation(me, { code: 'KLA', name: 'Kampala store' })
const router = await erp.catalog.create(me, {
  code: 'HW-RTR',
  name: 'Wireless router',
  unit: 'unit',
  unitPrice: Money.of(450_000n, 'UGX'),
})
await erp.inventory.track(me, router.id)

await erp.inventory.receive(me, {
  locationId: store.id,
  occurredOn: '2026-07-02',
  lines: [{ itemId: router.id, quantity: '10', unitCost: Money.of(300_000n, 'UGX') }],
  idempotencyKey: 'grn-0412',
})
await erp.inventory.issue(me, {
  locationId: store.id,
  occurredOn: '2026-07-03',
  lines: [{ itemId: router.id, quantity: '4' }],
  idempotencyKey: 'job-1182',
})

const [stock] = await erp.inventory.items(me, [router.id])
```

## What it does

- **Locations and tracking**: create locations, and `track` the goods whose stock you keep. A service cannot be tracked.
- **Moves**: `receive`, `issue`, `transfer`, `count` and `reverse`. Each takes an `idempotencyKey`, so a retried request moves stock once. Quantities are exact decimal strings to six places.
- **Units of measure**: lines can be entered in any unit defined on the catalog item, such as bags of 50 kg. Stock is kept in the base unit, and each line returns what was typed.
- **Lots and expiry**: items can be tracked by lot, or by lot with an expiry date. Issues pick first-expired-first-out or first-in-first-out, never take an expired lot unless you name it, and `expiringWithin` lists what is about to expire.
- **Cost**: moving average by default, or FIFO with cost layers. Set `inventory.costing` before the first move; after that it is locked. Journals post the value the stock held.
- **Stock shortfalls**: for tills that sell offline, `shortfall: 'record'` accepts a sale past stock and records the rest as a shortfall at the item's current cost. The next receipt settles it and corrects the cost. `shortfalls.list` shows open ones and `shortfalls.writeOff` gives up on one.
- **Documents**: posted and voided invoices and bills move the stock of tracked items.
- **Checks**: `verify` reconciles stock value to the inventory account and reports lots, layers and shortfalls that do not add up. A move that would take more than a location holds fails with `INSUFFICIENT_STOCK`.

## Works with

Needs `ledger` and `catalog`, and `documents` unless `fromDocuments` is `false`. Add `settings` for the stock, cost of sales, adjustment and purchases accounts. `manufacturing` uses it to take components out and bring finished goods in.

## Links

- [Inventory guide](https://core.pimabill.com/guides/inventory/) and [selling past stock](https://core.pimabill.com/guides/inventory-offline-sales/)
- [API reference](https://core.pimabill.com/reference/api/inventory/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/inventory)
- Licence: Apache-2.0
