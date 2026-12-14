# @pimacore/inventory

## 0.2.0

### Minor Changes

- d38a48b: New `@pimacore/inventory` module: stock by location at moving-average cost. Receipts, issues, transfers, counts and reversals are posted to the ledger in the same transaction. Posted and voided invoices and bills move the stock of tracked items. Quantities are exact to six decimal places. `inventory.verify` reconciles stock value to the inventory account. The umbrella package exports `inventory` and `INSUFFICIENT_STOCK`.
  
  The ledger's internal API, used by other modules, adds `balanceAsOf`.

### Patch Changes

- Updated dependencies [4baf641]
- Updated dependencies [235045d]
- Updated dependencies [d38a48b]
- Updated dependencies [add1fbf]
- Updated dependencies [4baf641]
- Updated dependencies [6896fcf]
- Updated dependencies [4baf641]
  - @pimacore/documents@0.2.0
  - @pimacore/ledger@0.2.0
  - @pimacore/storage@0.2.0
  - @pimacore/core@0.2.0
  - @pimacore/audit@0.2.0
  - @pimacore/catalog@0.2.0
  - @pimacore/settings@0.2.0
