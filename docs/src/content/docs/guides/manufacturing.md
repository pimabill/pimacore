---
title: Bills of materials
description: Versioned recipes with sub-assemblies, units and scrap, and an exact list of the raw components a quantity needs.
---

`manufacturing()` keeps a recipe for each item you make: what one run produces and the components it uses. A component that has a recipe of its own is a sub-assembly, so recipes nest to any depth.

```ts
import { createErp, manufacturing } from 'pimacore'

const erp = await createErp({ db, modules: [catalog(), manufacturing()] })
```

It needs `catalog`. Grant `manufacturing.read` to see recipes and `manufacturing.write` to change them.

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

## Operations

| Operation | Permission |
|---|---|
| `manufacturing.bom.create` | `manufacturing.write` |
| `manufacturing.bom.activate` | `manufacturing.write` |
| `manufacturing.bom.get`, `manufacturing.bom.list`, `manufacturing.bom.explode` | `manufacturing.read` |

Events: `manufacturing.bom.created` and `manufacturing.bom.activated`.
