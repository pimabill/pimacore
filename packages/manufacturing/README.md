# @pimacore/manufacturing

Bills of materials and production orders: versioned recipes with sub-assemblies, units and scrap, and orders that turn components into finished goods at their true cost.

## Install

```bash
pnpm add @pimacore/manufacturing
```

Apps normally install `pimacore`, which re-exports `manufacturing()` and `BOM_CYCLE`. Install `@pimacore/manufacturing` on its own for a library or pack that needs its types.

## Quick start

Write a recipe, work out what 100 loaves need, then bake them. Production orders need `inventory`, `ledger` and `settings`; recipes alone need only `catalog`.

```ts
import { DatabaseSync } from 'node:sqlite'
import {
  catalog,
  createErp,
  ctx,
  inventory,
  ledger,
  Money,
  manufacturing,
  nodeSqliteExecutor,
  settings,
} from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger(), catalog(), settings(), inventory({ fromDocuments: false }), manufacturing()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

// Production moves stock, so the stock accounts and a work in progress account must exist.
const account = (code: string, name: string, type: 'asset' | 'expense') =>
  erp.ledger.createAccount(me, {
    code,
    name,
    type,
    normalBalance: 'debit',
    currency: 'UGX',
  })
await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.settings.set(
  me,
  'inventory.asset_account_id',
  (await account('1300', 'Stock', 'asset')).id,
)
await erp.settings.set(
  me,
  'inventory.cogs_account_id',
  (await account('5000', 'Cost of sales', 'expense')).id,
)
await erp.settings.set(
  me,
  'inventory.adjustment_account_id',
  (await account('5100', 'Stock losses', 'expense')).id,
)
await erp.settings.set(
  me,
  'inventory.purchases_account_id',
  (await account('5200', 'Purchases', 'expense')).id,
)
await erp.settings.set(
  me,
  'manufacturing.wip_account_id',
  (await account('1350', 'Work in progress', 'asset')).id,
)

const mill = await erp.inventory.createLocation(me, { code: 'MILL', name: 'Mill store' })
const item = async (code: string, unit: string) => {
  const created = await erp.catalog.create(me, {
    code,
    name: code,
    unit,
    unitPrice: Money.of(1_000n, 'UGX'),
  })
  await erp.inventory.track(me, created.id)
  return created
}
const flour = await item('FLOUR', 'kg')
const yeast = await item('YEAST', 'kg')
const loaf = await item('LOAF', 'unit')

// A recipe: one run makes 10 loaves from 5 kg of flour and 0.1 kg of yeast.
await erp.manufacturing.createBom(me, {
  itemId: loaf.id,
  outputQuantity: '10',
  lines: [
    { componentItemId: flour.id, quantity: '5' },
    { componentItemId: yeast.id, quantity: '0.1' },
  ],
  activate: true,
})
const need = await erp.manufacturing.explodeBom(me, loaf.id, '100')

// Put the components on the shelf, then bake 100 loaves.
await erp.inventory.receive(me, {
  locationId: mill.id,
  occurredOn: '2026-09-01',
  lines: [
    { itemId: flour.id, quantity: '100', unitCost: Money.of(3_000n, 'UGX') },
    { itemId: yeast.id, quantity: '5', unitCost: Money.of(20_000n, 'UGX') },
  ],
  idempotencyKey: 'grn-1',
})
const order = await erp.manufacturing.planProduction(me, {
  itemId: loaf.id,
  locationId: mill.id,
  quantity: '100',
  idempotencyKey: 'plan-bake-1',
})
const done = await erp.manufacturing.completeProduction(me, {
  orderId: order.id,
  producedQuantity: '100',
  occurredOn: '2026-09-02',
  idempotencyKey: 'complete-bake-1',
})
```

## What it does

- **Recipes**: `createBom` adds a version of an item's recipe. A version is never edited. `activateBom` makes it the item's one active version.
- **Sub-assemblies**: a component with a recipe of its own is a sub-assembly, to any depth. A recipe that would contain itself fails with `BOM_CYCLE`.
- **Units and scrap**: component quantities can be entered in any unit of the component and are kept in its base unit. A scrap percent per line allows for waste.
- **`explodeBom`**: lists the raw components a quantity needs, with sub-assemblies expanded and scrap applied, rounded up once at the end so a plan never falls short.
- **Production orders**: `planProduction` fixes a recipe version for a run. `completeProduction` takes the components out and brings the finished goods in, in one step. The goods cost the components plus overhead, divided over the good quantity. `reverseProduction` undoes it.
- **Waste, overhead and lots**: waste can be expensed to its own account, overhead posts to its own account, and work in progress is nil after every completed order. Finished goods kept by lot get a lot, and an expiry taken from the components when needed.
- **Safe to retry**: every command takes an `idempotencyKey`.

## Works with

Recipes need `catalog`. Production orders also need `inventory` and `ledger`, and `settings` for `manufacturing.wip_account_id` and, when used, the overhead and waste accounts.

## Links

- [Bills of materials and production guide](https://core.pimabill.com/guides/manufacturing/)
- [API reference](https://core.pimabill.com/reference/api/manufacturing/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/manufacturing)
- Licence: Apache-2.0
