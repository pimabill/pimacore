---
"@pimacore/inventory": minor
"@pimacore/settings": minor
"@pimacore/documents": minor
"@pimacore/invoice": minor
---

Stock can be valued first-in, first-out. Set `inventory.costing` to `fifo` before the tenant's first stock move (the default stays `moving_average`); after that, changing it is refused with `COSTING_LOCKED`. Under FIFO every receipt is a cost layer, issues take the oldest layers first, the item's value is the sum of its layers, and journals post the value the layers held. A layer part-taken keeps the rounding remainder, and reversals, transfers and counts work layer by layer. Items without lots get hidden layers that `stockByLot` never lists.

Lot values are now always true: a lot's value is never negative and a lot with nothing left holds exactly zero, under both methods. On moving average, whatever a lot cannot give up moves to the item's other lots. `verify` also reports `lot_value_negative` and `lot_value_without_stock`.

Bills can receive lot-tracked items. Bill lines take an optional `lot` and `expiresOn` (also on the invoice builder's lines), passed to the receipt. A lot-tracked line without a lot still fails with `LOT_REQUIRED`, and its fix says to add the lot code.

`@pimacore/settings` lets a module vouch for the keys it owns: `settings.set` asks the module providing `settingGuardApi` before storing a value. Run `erp.migrate()` after upgrading.
