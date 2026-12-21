---
title: Bills of materials and production
description: Versioned recipes with sub-assemblies, units and scrap, an exact list of the raw components a quantity needs, and production orders that turn components into finished goods at their true cost.
---

`manufacturing()` keeps a recipe for each item you make: what one run produces and the components it uses. A component that has a recipe of its own is a sub-assembly, so recipes nest to any depth.

```ts
import { createErp, manufacturing } from 'pimacore'

const erp = await createErp({ db, modules: [catalog(), manufacturing()] })
```

It needs `catalog`. Grant `manufacturing.read` to see recipes and orders, `manufacturing.write` to change recipes and plan orders, and `manufacturing.produce` to complete and reverse them. Production orders also need `inventory()` and `ledger()`; recipes alone do not.

## Versions

A recipe is a version. Create one with `createBom`; a version is never edited afterwards. To change a recipe, create a new version and activate it. Each item has at most one active version, and the others stay on record.

```ts
const bom = await erp.manufacturing.createBom(ctx, {
  itemId: loaf.id,
  outputQuantity: '10', // one run makes 10 loaves, in the item's base unit
  lines: [
    { componentItemId: flour.id, quantity: '1', unit: 'bag', scrapPercent: '2.5' },
    { componentItemId: yeast.id, quantity: '0.2' },
  ],
  activate: true,
})

// Later: a new version, then switch to it.
const v2 = await erp.manufacturing.createBom(ctx, { itemId: loaf.id, lines: [/* … */] })
await erp.manufacturing.activateBom(ctx, v2.id)
```

Both commands only work on goods; a service cannot be made or used up. Activating the active version again changes nothing.

## Units and scrap

A line's `quantity` is in the component's base unit, or in any unit you defined for it with `defineItemUnit` when you give `unit`. The quantity is converted exactly when the version is created and kept in the base unit, so later changes to the unit do not change the recipe. A quantity that does not convert to a whole number of millionths fails with `QUANTITY_PRECISION`.

`scrapPercent` is extra component to allow for waste, from `0` to `100`. A line of `10` with `scrapPercent: '5'` needs `10.5`.

## Cycles

A version that would make an item contain itself, directly or through any number of sub-assemblies, is refused with `BOM_CYCLE`. The error names the path. The check runs when a version is created and when it is activated.

## What a quantity needs

`explodeBom` lists the raw components needed to make a quantity of an item. Sub-assemblies are expanded at any depth and scrap is applied at every level. It changes nothing.

```ts
const need = await erp.manufacturing.explodeBom(ctx, loaf.id, '25')
// { itemId, quantity: '25', bomId, components: [{ itemId: flour.id, quantity: '…' }, …] }
```

Quantities are in each component's base unit. Nothing is rounded along the way: each component's total is rounded up once, to the next millionth, so a plan never falls short. An item with no active version fails with `NOT_FOUND`.

## Production orders

A production order is one run of a recipe at a location. Plan it, complete it, and reverse it if it was wrong.

```ts
const order = await erp.manufacturing.planProduction(ctx, {
  itemId: loaf.id,
  locationId: store.id,
  quantity: '100',
  idempotencyKey: 'plan-2026-09-01-bake',
})

const done = await erp.manufacturing.completeProduction(ctx, {
  orderId: order.id,
  producedQuantity: '96',
  wasteQuantity: '4',
  overhead: Money.of(40_000n, 'UGX'),
  idempotencyKey: 'complete-2026-09-01-bake',
})
```

Planning fixes the recipe version: the one you give as `bomId`, or the item's active version. A later change to the active version does not touch a planned order. The order gets a number (`PO-000001`, or the `number` you give).

Completing is one step. It takes the recipe's components out of the location, then brings the finished goods in:

- Components are the order's own recipe lines, scaled to everything started (`producedQuantity` plus `wasteQuantity`), with scrap applied and each component rounded up once to the next millionth. A component that is itself a sub-assembly is taken from stock like any other: make it first with its own order. If there is not enough, the order fails with `INSUFFICIENT_STOCK` and nothing is written.
- Components of items kept by lot are picked by the usual rules (earliest expiry first for items with expiry, otherwise oldest first, and never an expired lot). The stock moves are recorded against the order, so `moves` can find them by source type `production_order`.
- The finished goods come in at the cost of the components, plus `overhead`, divided over `producedQuantity`. The whole cost lands in the goods; none is lost to rounding.
- Components used beyond the recipe go in `extraComponents`. Output that was made but lost goes in `wasteQuantity`. Their cost stays in the good output, unless a waste account is set: then the cost of the extra components and the lost output's share of everything else is expensed to it instead.
- Work in progress is debited when components leave and credited when the goods arrive; overhead and waste post to their own accounts, so work in progress is nil for every completed order.

A finished item kept by lot gets a lot named by `lot`, or the order number. If it also has expiry dates, the lot takes `expiresOn`, or else the earliest expiry among the lots the components came from. If neither exists, completing fails with `EXPIRY_REQUIRED` and nothing is written.

Set the accounts once, in settings, or name them on the command:

| Setting | Command field | Needed |
|---|---|---|
| `manufacturing.wip_account_id` | `wipAccountId` | Always |
| `manufacturing.overhead_account_id` | `overheadAccountId` | When there is overhead |
| `manufacturing.waste_account_id` | `wasteAccountId` | Optional |

A missing account fails with `PRODUCTION_ACCOUNT_REQUIRED`. The stock accounts are the inventory module's own.

### Reversing

`reverseProduction` undoes a completed order in one step: the finished goods leave, the components return with the value they left with, and any overhead and waste entries are reversed. If the goods are no longer there, it fails with `INSUFFICIENT_STOCK` and nothing changes. An order is reversed once, and a reversed order cannot be completed again; plan a new one.

### Retries

Every command takes an `idempotencyKey`. Repeating a request with the same key returns the same order and moves nothing again. The same key with a different request fails with `IDEMPOTENCY_CONFLICT`. Completing or reversing an order that is not in the right state fails with `PRODUCTION_ORDER_STATE`.

Run these commands inside the host's transaction (`withTx`) so that a failure leaves nothing behind.

## Operations

| Operation | Permission |
|---|---|
| `manufacturing.bom.create` | `manufacturing.write` |
| `manufacturing.bom.activate` | `manufacturing.write` |
| `manufacturing.bom.get`, `manufacturing.bom.list`, `manufacturing.bom.explode` | `manufacturing.read` |
| `manufacturing.order.plan` | `manufacturing.write` |
| `manufacturing.order.complete`, `manufacturing.order.reverse` | `manufacturing.produce` |
| `manufacturing.order.get`, `manufacturing.order.list` | `manufacturing.read` |

Events: `manufacturing.bom.created`, `manufacturing.bom.activated`, `manufacturing.order.planned`, `manufacturing.order.completed` and `manufacturing.order.reversed`.
