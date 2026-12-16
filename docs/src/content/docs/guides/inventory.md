---
title: Inventory
description: Stock by location at moving-average cost, posted to the ledger and kept in step with invoices and bills.
---

`inventory()` keeps stock of catalog items by location. Each move posts its value to the ledger in the same transaction. When an invoice or bill for a tracked item posts or is voided, stock moves with it.

```ts
import { createErp, inventory } from 'pimacore'

const erp = await createErp({
  db,
  modules: [ledger(), parties(), catalog(), approvals(), documents(), settings(), inventory()],
})
```

It needs `ledger` and `catalog`. While `fromDocuments` is on, which is the default, it also needs `documents`. `settings` is optional; without it, pass the accounts in the options.

## Set up

Track the items whose stock you keep, and create a location for each place stock is kept. Only goods have stock: a catalog item is `kind: 'goods'` unless you create it as `kind: 'service'`, and tracking a service fails with `INVALID_INPUT`.

```ts
const shop = await erp.inventory.createLocation(ctx, { code: 'KLA', name: 'Kampala store' })
await erp.inventory.track(ctx, router.id)   // a catalog item of kind 'goods'

await erp.settings.set(ctx, 'inventory.asset_account_id', stockOnHand.id)
await erp.settings.set(ctx, 'inventory.cogs_account_id', costOfSales.id)
await erp.settings.set(ctx, 'inventory.adjustment_account_id', stockLosses.id)
await erp.settings.set(ctx, 'inventory.purchases_account_id', purchases.id)
await erp.settings.set(ctx, 'inventory.default_location_id', shop.id)
```

| Setting | Used for |
|---|---|
| `inventory.asset_account_id` | The stock asset account. Every move with value posts to it. |
| `inventory.cogs_account_id` | Debited with the cost of stock issued or sold |
| `inventory.adjustment_account_id` | Takes count gains and losses |
| `inventory.purchases_account_id` | Credited when stock is received. For bills, use the account the bill's posting rule debits. |
| `inventory.default_location_id` | The location invoices and bills move stock from and to |

The settings take precedence over `inventory({ accounts: { inventoryAccountId, cogsAccountId, adjustmentAccountId, purchasesAccountId } })`. An item's stock is kept in the currency of its catalog price.

## Moves

Every move takes an `idempotencyKey`. Sending the same request again returns the original move. Reusing the key with a different request fails with `IDEMPOTENCY_CONFLICT`.

```ts
await erp.inventory.receive(ctx, {
  locationId: shop.id,
  occurredOn: '2026-07-02',
  reference: 'GRN 0412',
  lines: [{ itemId: router.id, quantity: '10', unitCost: Money.of(300_000n, 'UGX') }],
  idempotencyKey: 'grn-0412',
})

await erp.inventory.issue(ctx, {
  locationId: shop.id,
  lines: [{ itemId: router.id, quantity: '4' }],
  idempotencyKey: 'job-1182',
})

await erp.inventory.transfer(ctx, {
  fromLocationId: shop.id,
  toLocationId: branch.id,
  lines: [{ itemId: router.id, quantity: '3' }],
  idempotencyKey: 'transfer-0007',
})

await erp.inventory.count(ctx, {
  locationId: shop.id,
  lines: [{ itemId: router.id, counted: '7' }],
  idempotencyKey: 'count-2026-07',
})
```

| Move | Stock | Journal |
|---|---|---|
| `receive` | Adds stock at `unitCost × quantity` | Debit inventory, credit `creditAccountId` or the purchases account |
| `issue` | Takes stock at the moving-average cost | Debit `debitAccountId` or cost of goods sold, credit inventory |
| `transfer` | Moves stock between locations | None: value is unchanged |
| `count` | Brings the location to the counted quantity | Debit or credit the adjustment account for the difference |
| `reverse` | Undoes a move once | The opposite of the original move |

Quantities are exact decimal strings with up to six decimal places, so you can keep cable by the metre or flour by the kilogram. Values round half-up to the currency's minor unit.

A move that would take more stock out of a location than it holds fails with `INSUFFICIENT_STOCK`. A move dated in a closed period fails with `PERIOD_CLOSED`.

## Units

An item's own `unit` is its base unit, and stock is always kept in it. Define the other units you buy, sell or count in, with how many base units one of them holds:

```ts
// Sugar is kept in kg.
await erp.catalog.defineItemUnit(ctx, sugar.id, { unit: 'bag', factor: '50' })
await erp.catalog.defineItemUnit(ctx, sugar.id, { unit: 'g', factor: '0.001' })

await erp.inventory.receive(ctx, {
  locationId: shop.id,
  lines: [{ itemId: sugar.id, quantity: '3', unit: 'bag', unitCost: Money.of(200_000n, 'UGX') }],
  idempotencyKey: 'grn-0413',
})
// 150 kg on hand, worth UGX 600,000.
```

`receive`, `issue`, `transfer` and `count` lines take an optional `unit`: one of the item's defined units, or its base unit. Without `unit` the quantity is in the base unit, as before. The quantity is converted exactly, so the item's quantity, value and moving-average cost are the same whichever unit a move was entered in.

- On `receive`, `unitCost` is per the unit you give. On `count`, `unitCost` is always per base unit.
- A unit the item does not have fails with `UNIT_UNKNOWN`.
- A quantity that does not convert to a whole number of millionths of the base unit fails with `QUANTITY_PRECISION`. Round it, or enter it in the base unit.
- Each move line returned by `moves` and `getMove` carries `enteredUnit` and `enteredQuantity`: what was typed, so screens can show "3 bags" next to "150 kg". The entered quantity has the sign of the line; for a count it is the counted quantity. Both are `null` when no unit was given.

`toBase` does the same conversion on its own:

```ts
await erp.catalog.toBase(ctx, sugar.id, '1500', 'g') // "1.5"
await erp.catalog.listItemUnits(ctx, sugar.id)
await erp.catalog.removeItemUnit(ctx, sugar.id, 'g')
```

Defining a unit again with the same factor changes nothing. A unit that any move used keeps its factor and cannot be removed: both fail with `UNIT_IN_USE`. An item's base unit cannot change while it has other units defined.

## Cost

Cost is the moving average across all locations: the item's total value divided by its total quantity. A receipt at a different price changes the average; an issue leaves it unchanged. Issuing the last of an item takes all of its remaining value, so an empty item is never left with value.

A count that finds stock of an item with none on hand has no average to value it at, so give `unitCost` on that line.

```ts
const [item] = await erp.inventory.items(ctx, [router.id])
item.quantity     // "15"
item.value        // Money: UGX 4,650,000
item.averageCost  // Money: UGX 310,000

await erp.inventory.levels(ctx, { itemId: router.id })
// [{ itemId, locationId: shop.id, quantity: '12' }, { itemId, locationId: branch.id, quantity: '3' }]
```

## Invoices and bills

Stock follows documents with tracked items, inside the transaction that posts or voids them:

- **A posted invoice** issues its tracked lines from the default location and books their cost to cost of goods sold.
- **A posted bill** receives its tracked lines at their net amounts and credits the purchases account. When that is the account the bill's posting rule debited, the stock's cost moves from purchases into inventory, and cost of sales picks it up when the stock is sold.
- **A voided invoice** returns the stock at the value it left with. **A voided bill** takes the stock back out at the current average cost. Both are dated on the void's reversal date.

Lines without an item, or with an untracked item such as a service, are left alone. A void that would take out stock which has already been sold fails with `INSUFFICIENT_STOCK`. Pass `inventory({ fromDocuments: false })` to move stock only through your own calls.

To find the stock a document moved:

```ts
await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: invoice.id })
```

## Reversing a move

```ts
await erp.inventory.reverse(ctx, move.id, { reason: 'Entered against the wrong job', occurredOn: '2026-07-13' })
```

Stock that came in leaves at the current average cost. Stock that went out returns at the value it left with. A transfer moves back. A move is reversed once; reversing it again fails with `CONFLICT`.

## Checking

```ts
const result = await erp.inventory.verify(ctx)
result.valid    // true
result.issues   // []
```

`verify` recomputes each item's quantity and value from its moves and checks that location balances add up. It also checks that the stock value equals the balance of the inventory account, so post to that account only through stock moves. `erp.verify()` runs it with the other modules' checks.

## Concurrency

Every move locks the items it touches, in id order, so two tills selling the last unit at once never both succeed: one takes it and the other gets `INSUFFICIENT_STOCK`. Two identical requests sent at once record one move. The other fails with `RETRYABLE_CONFLICT`; retry the whole transaction and it returns the original.

## Permissions

| Permission | Allows |
|---|---|
| `inventory.read` | Locations, levels, items, moves, verify |
| `inventory.write` | Locations, tracking, receive, issue, transfer, reverse |
| `inventory.adjust` | Counts |
