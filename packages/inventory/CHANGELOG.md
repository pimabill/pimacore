# @pimacore/inventory

## 0.2.2

### Patch Changes

- Updated dependencies [2eaaa53]
  - @pimacore/core@0.2.2
  - @pimacore/audit@0.2.2
  - @pimacore/catalog@0.2.2
  - @pimacore/documents@0.2.2
  - @pimacore/ledger@0.2.2
  - @pimacore/settings@0.2.2
  - @pimacore/storage@0.2.2

## 0.2.1

### Patch Changes

- 8fb90b6: Every package now has a README for its npm page: what it does, how to install it, a quick start that runs as written, what it works with, and links to the guide and API reference. The root README lists every module and what is new in this release.
- Updated dependencies [8fb90b6]
  - @pimacore/core@0.2.1
  - @pimacore/storage@0.2.1
  - @pimacore/audit@0.2.1
  - @pimacore/ledger@0.2.1
  - @pimacore/catalog@0.2.1
  - @pimacore/documents@0.2.1
  - @pimacore/settings@0.2.1

## 0.2.0

### Minor Changes

- 5e20850: Stock can be valued first-in, first-out. Set `inventory.costing` to `fifo` before the tenant's first stock move (the default stays `moving_average`); after that, changing it is refused with `COSTING_LOCKED`. Under FIFO every receipt is a cost layer, issues take the oldest layers first, the item's value is the sum of its layers, and journals post the value the layers held. A layer part-taken keeps the rounding remainder, and reversals, transfers and counts work layer by layer. Items without lots get hidden layers that `stockByLot` never lists.
  
  Lot values are now always true: a lot's value is never negative and a lot with nothing left holds exactly zero, under both methods. On moving average, whatever a lot cannot give up moves to the item's other lots. `verify` also reports `lot_value_negative` and `lot_value_without_stock`.
  
  Bills can receive lot-tracked items. Bill lines take an optional `lot` and `expiresOn` (also on the invoice builder's lines), passed to the receipt. A lot-tracked line without a lot still fails with `LOT_REQUIRED`, and its fix says to add the lot code.
  
  `@pimacore/settings` lets a module vouch for the keys it owns: `settings.set` asks the module providing `settingGuardApi` before storing a value. Run `erp.migrate()` after upgrading.
- d38a48b: New `@pimacore/inventory` module: stock by location at moving-average cost. Receipts, issues, transfers, counts and reversals are posted to the ledger in the same transaction. Posted and voided invoices and bills move the stock of tracked items. Quantities are exact to six decimal places. `inventory.verify` reconciles stock value to the inventory account. The umbrella package exports `inventory` and `INSUFFICIENT_STOCK`.
  
  The ledger's internal API, used by other modules, adds `balanceAsOf`.
- 4c4bf17: Items can be counted in more than one unit. `catalog.defineItemUnit` says how many of the item's base unit one bag, box or gram holds, `catalog.removeItemUnit` removes it, and `catalog.toBase` converts a quantity exactly, failing with `UNIT_UNKNOWN` or `QUANTITY_PRECISION` when it cannot. Inventory receipt, issue, transfer and count lines take an optional `unit`; stock stays in the base unit, and each move line returns `enteredUnit` and `enteredQuantity`. A unit used by a move cannot be removed (`UNIT_IN_USE`). Run `erp.migrate()` after upgrading.
- 3842163: Production orders. `manufacturing.planProduction` fixes a recipe version for a run; `completeProduction` takes the components out (lots by the usual picking rules, debited to work in progress) and brings the finished goods in at the components' cost plus overhead, divided over the good quantity, in one step. Waste stays in the goods' cost unless a waste account is set, then it is expensed; work in progress nets to zero for every completed order. Finished goods of an item kept by lot get a lot (the given code or the order number) and an expiry (given, or the earliest among the components' lots). `reverseProduction` undoes both stock moves and any overhead and waste entries. All three are idempotent on their keys and need `manufacturing.produce`. Set `manufacturing.wip_account_id`, and optionally `manufacturing.overhead_account_id` and `manufacturing.waste_account_id`, in settings. Installing `inventory()` and `ledger()` is needed for orders only.
  
  `@pimacore/inventory` exports `inventoryApi`, the internal interface other modules use to record an issue or receipt against their own record and to reverse it.
  
  `explodeBom` is much faster on deep recipes that reuse sub-assemblies: each sub-assembly's needs are worked out once. Results are unchanged. Run `erp.migrate()` after upgrading.
- 45bddcd: Items can be tracked by lot, or by lot with an expiry date. `inventory.setTracking` chooses `none` (the default, unchanged), `lot` or `lot_expiry`, and is refused with `TRACKING_LOCKED` while the item has stock. For tracked items, receipt and count lines take a `lot` (and `expiresOn`), and issue and transfer lines either name `lots` or are picked first-expired-first-out (`fefo`) or first-in-first-out (`fifo`). Expired lots are never picked automatically; naming one needs `allowExpired: true` and is audited. Reversals return stock to its lots, and a posted invoice picks lots too. New queries: `stockByLot` and `expiringWithin`. New error codes: `LOT_REQUIRED`, `EXPIRY_REQUIRED`, `LOT_EXPIRED`, `LOT_UNKNOWN`, `LOT_EXPIRY_MISMATCH`, `TRACKING_LOCKED`. Move lines return `lotId`, stock items return `tracking`, and `verify` can report `lot_mismatch`. Run `erp.migrate()` after upgrading.
- bd13530: Sales can be accepted past stock and the shortage flagged, for tills that sell offline. `inventory.stock.issue` and `inventory.stock.transfer` take `shortfall: 'reject' | 'record'`; `'reject'` (the default) behaves as before. With `'record'`, what is in stock is taken by the usual rules and the rest becomes a shortfall: a separate record valued at the item's current cost, booked to cost of sale against the new stock shortfall clearing account (`inventory.shortfall_clearing_account_id`), so lots, layers and balances never go negative. The next receipt of the item at that location settles open shortfalls oldest first, books the difference from the estimate to cost of sale, and stocks the rest; bills and production orders settle them too. `erp.inventory.shortfalls.list` shows them, and `shortfalls.writeOff` (permission `inventory.write_off`, account `inventory.shortage_account_id`) gives up on one. `inventory.shortfall.recorded`, `inventory.shortfall.settled` and `inventory.shortfall.written_off` are emitted. Reversing a move undoes its shortfalls and settlements, and `verify` reports `shortfall_mismatch` when the clearing account disagrees with the open shortfalls. Set `inventory.document_shortfall` to `record` to let invoices sell past stock the same way. Run `erp.migrate()` after upgrading.

### Patch Changes

- 52bb6f6: Catalog items have a `kind`: `'goods'` (the default) or `'service'`. Create, update and list take it, and `catalog.item.list` can return only one kind. Inventory refuses to track a service, which has no stock. Run `erp.migrate()` after upgrading: existing items become goods.
- Updated dependencies [fb92254]
- Updated dependencies [4baf641]
- Updated dependencies [235045d]
- Updated dependencies [5e20850]
- Updated dependencies [9ff8e50]
- Updated dependencies [d38a48b]
- Updated dependencies [52bb6f6]
- Updated dependencies [4c4bf17]
- Updated dependencies [add1fbf]
- Updated dependencies [4baf641]
- Updated dependencies [6896fcf]
- Updated dependencies [4baf641]
  - @pimacore/core@0.2.0
  - @pimacore/storage@0.2.0
  - @pimacore/documents@0.2.0
  - @pimacore/ledger@0.2.0
  - @pimacore/settings@0.2.0
  - @pimacore/catalog@0.2.0
  - @pimacore/audit@0.2.0
