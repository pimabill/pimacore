---
"@pimacore/catalog": minor
"@pimacore/inventory": minor
---

Items can be counted in more than one unit. `catalog.defineItemUnit` says how many of the item's base unit one bag, box or gram holds, `catalog.removeItemUnit` removes it, and `catalog.toBase` converts a quantity exactly, failing with `UNIT_UNKNOWN` or `QUANTITY_PRECISION` when it cannot. Inventory receipt, issue, transfer and count lines take an optional `unit`; stock stays in the base unit, and each move line returns `enteredUnit` and `enteredQuantity`. A unit used by a move cannot be removed (`UNIT_IN_USE`). Run `erp.migrate()` after upgrading.
