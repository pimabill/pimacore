---
title: Selling past stock (offline sales)
description: Accept a sale the books cannot cover, flag the shortage, and settle it when stock arrives.
---

A till that works offline sells from the stock it last knew about. By the time its sales reach the server, another till may have sold the last unit. Refusing the sale is not an option, because the goods have already left. Ask for the shortage to be recorded instead.

```ts
const move = await erp.inventory.issue(ctx, {
  locationId: shop.id,
  lines: [{ itemId: router.id, quantity: '3' }],
  shortfall: 'record',
  idempotencyKey: 'till-7-sale-1042',
})
```

`shortfall` is `'reject'` or `'record'`. The default is `'reject'`: a line that asks for more than the location holds fails with `INSUFFICIENT_STOCK` and nothing is written. `inventory.stock.transfer` takes the same option.

## What `record` does

The stock that is there is taken as usual: the same picking rules, expiry rules and cost (the moving average, or the oldest FIFO layers). Lots, layers and balances never go negative. The part that is not there becomes a **shortfall**, a separate record:

- Expired lots are never sold. If the stock that is left has expired, the in-date part still short is the shortfall, with `reason: 'expired_only'`. Otherwise the reason is `'none_left'`.
- A named lot that holds less than the line asks for goes short on that lot's part only.
- On a transfer, what the source cannot give is a shortfall at the source; the rest moves.

The shortfall is valued when it is made, at the item's current unit cost: the moving average, or the newest FIFO layer's cost. An item that is out of stock uses the cost of the last stock that came in. An item that never had stock has no cost: the shortfall is `unvalued` and its estimate is 0.

The cost of the sale is booked straight away. The estimate is debited to the cost account (or the account you passed as `debitAccountId`) and credited to the **stock shortfall clearing** account, a current liability for goods sold but not yet received. The move still posts one balanced journal.

Set the account once:

```ts
await erp.settings.set(ctx, 'inventory.shortfall_clearing_account_id', clearing.id)
await erp.settings.set(ctx, 'inventory.shortage_account_id', shortages.id)
```

Recording a shortfall fails with `INVALID_INPUT` when the clearing account is not set and the shortfall has a value.

## The accounts

| Step | Debit | Credit |
|---|---|---|
| A sale takes stock worth `T` and records a shortfall estimated at `E` | Cost of sale (or `debitAccountId`) `T + E` | Inventory `T`, stock shortfall clearing `E` |
| A receipt of value `V` settles units whose estimate is `Es` and whose received value is `Vs`, and stocks the rest | Inventory `V - Vs`, stock shortfall clearing `Es`, cost of sale `Vs - Es` | The receipt's credit account (purchases, or the account the bill posts to) `V` |
| A shortfall is written off with `E` still open | Stock shortfall clearing `E` | Stock shortage `E` |

When `Vs` is less than `Es`, the cost of sale line is a credit of `Es - Vs` instead. The settled units never enter inventory, so the receipt posts no inventory line for them. An unvalued shortfall has `E = 0`, so its sale posts nothing for it and the whole received value reaches cost of sale at settlement.

## Settling

A later receipt of the item at the same location settles open shortfalls first, oldest first, inside the same move. The settled quantity never enters the balance. The rest of the receipt is stocked normally.

- The received value of the settled units clears the estimate from the clearing account.
- The difference between the two goes to cost of sale. Once every shortfall is settled, the clearing account nets to zero.
- A receipt with a lot records which lot settled it.
- Receipts from bills and production orders settle shortfalls the same way.

```ts
await erp.inventory.receive(ctx, {
  locationId: shop.id,
  lines: [{ itemId: router.id, quantity: '5', unitCost: Money.of(330_000n, 'UGX') }],
  idempotencyKey: 'grn-0420',
})
```

If a receipt covers only part of a shortfall, the rest stays open for the next one.

## Looking at shortfalls

```ts
const open = await erp.inventory.shortfalls.list(ctx, { status: 'open' })
// [{ id, itemId, locationId, quantity: '2', originalQuantity: '3', estimatedValue, openValue,
//    settledValue, unvalued, status: 'open', reason: 'none_left', moveId, settlements: [...] }]
```

`list` takes `itemId`, `locationId`, `status` (`open`, `settled`, `written_off` or `reversed`) and `moveId`. Each shortfall lists the receipts that settled it, with the lot of each. It needs `inventory.read`.

The move emits `inventory.shortfall.recorded` for each shortfall it records, and a receipt emits `inventory.shortfall.settled` for each shortfall it settles in part or in full. Deliver them through the outbox relay to tell the owner.

## Writing off

When the stock will never arrive, the owner can give up on a shortfall:

```ts
await erp.inventory.shortfalls.writeOff(ctx, shortfall.id, { reason: 'Counted twice at the till' })
```

The open estimate is debited to the clearing account and credited to the stock shortage account, and the shortfall is `written_off`. It can no longer be settled, so a later receipt is stocked in full. Writing off twice changes nothing; a shortfall that is settled cannot be written off (`SHORTFALL_NOT_OPEN`). It needs `inventory.write_off`, and emits `inventory.shortfall.written_off`.

## Reversing

`inventory.move.reverse` undoes a move that recorded or settled a shortfall, and puts the books back as they were:

- Reversing a sale that recorded a shortfall cancels what is still open. A part that a receipt already settled comes back into stock at the value it was settled at.
- Reversing a receipt that settled shortfalls opens them again.

Two cases are refused. A sale whose shortfall was written off cannot be reversed (`SHORTFALL_WRITTEN_OFF`). A receipt cannot be reversed once the sale it settled has been (`SHORTFALL_REVERSED`); correct the stock with an issue or a count instead.

## Checking

`verify` also checks that the clearing account holds the estimate of every open shortfall. A mismatch is reported as `shortfall_mismatch`. Post to the clearing account only through stock moves.

## Invoices

The stock moves that follow invoices keep the default: an invoice for more than the stock holds fails with `INSUFFICIENT_STOCK` and nothing is written. To accept such invoices, set `inventory.document_shortfall` to `record`:

```ts
await erp.settings.set(ctx, 'inventory.document_shortfall', 'record')
```

The values are `reject` (the default) and `record`; anything else fails with `INVALID_INPUT` when an invoice posts. With `record`, posting an invoice takes what is in stock and records the rest as a shortfall whose `source` is the document. Voiding the invoice reverses the move, which cancels the open shortfall. Bills are not affected by the setting, and a bill for the item settles open shortfalls like any receipt.
