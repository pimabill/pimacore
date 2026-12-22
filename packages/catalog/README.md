# @pimacore/catalog

Products and services with exact prices, tax codes and units of measure.

## Install

```bash
pnpm add @pimacore/catalog
```

Apps normally install `pimacore`, which re-exports `catalog()`. Install `@pimacore/catalog` on its own for a library or pack that needs its types.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { catalog, createErp, ctx, Money, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [catalog()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const flour = await erp.catalog.create(me, {
  code: 'FLOUR',
  name: 'Wheat flour',
  unit: 'kg',
  unitPrice: Money.of(4_500n, 'UGX'),
})

// Flour is also bought by the 50 kg bag. Quantities convert exactly.
await erp.catalog.defineItemUnit(me, flour.id, { unit: 'bag', factor: '50' })
const kilos = await erp.catalog.toBase(me, flour.id, '3', 'bag')
```

## What it does

- **Items**: a code, a name, a base unit, a unit price in `Money` and an optional tax code. Items can be deactivated.
- **Kind**: an item is `goods` (the default) or a `service`. Only goods can have stock.
- **Units**: `defineItemUnit` says how many base units a bag, box or gram holds. `toBase` converts a quantity exactly, and fails with `UNIT_UNKNOWN` or `QUANTITY_PRECISION` when it cannot. `listItemUnits` and `removeItemUnit` manage them. A unit that a stock move used cannot be removed.
- **Lookup**: `get` and `list`, filtered by active state or kind.

## Works with

`documents` lines can name an item to take its price and tax code. `inventory` tracks goods by their catalog item, and `manufacturing` builds recipes from them.

## Links

- [Inventory guide: units](https://core.pimabill.com/guides/inventory/#units)
- [API reference](https://core.pimabill.com/reference/api/catalog/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/catalog)
- Licence: Apache-2.0
