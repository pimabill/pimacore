---
"@pimacore/inventory": minor
"@pimacore/ledger": minor
"pimacore": minor
---

New `@pimacore/inventory` module: stock by location at moving-average cost. Receipts, issues, transfers, counts and reversals are posted to the ledger in the same transaction. Posted and voided invoices and bills move the stock of tracked items. Quantities are exact to six decimal places. `inventory.verify` reconciles stock value to the inventory account. The umbrella package exports `inventory` and `INSUFFICIENT_STOCK`.

The ledger's internal API, used by other modules, adds `balanceAsOf`.
