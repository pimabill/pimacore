# @pimacore/manufacturing

## 0.2.2

### Patch Changes

- Updated dependencies [2eaaa53]
  - @pimacore/core@0.2.2
  - @pimacore/audit@0.2.2
  - @pimacore/catalog@0.2.2
  - @pimacore/inventory@0.2.2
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
  - @pimacore/inventory@0.2.1
  - @pimacore/settings@0.2.1

## 0.2.0

### Minor Changes

- bbe88e1: New `@pimacore/manufacturing` module: multi-level bills of materials. `manufacturing.createBom` adds a version of an item's recipe, with components in any of their units and a scrap percent per line; `manufacturing.activateBom` makes it the item's one active version. A version that would contain itself at any depth is refused with `BOM_CYCLE`. `manufacturing.explodeBom` returns the raw components a quantity needs in base units, with sub-assemblies expanded and scrap applied. The umbrella package exports `manufacturing` and `BOM_CYCLE`. Run `erp.migrate()` after adding the module.
- 3842163: Production orders. `manufacturing.planProduction` fixes a recipe version for a run; `completeProduction` takes the components out (lots by the usual picking rules, debited to work in progress) and brings the finished goods in at the components' cost plus overhead, divided over the good quantity, in one step. Waste stays in the goods' cost unless a waste account is set, then it is expensed; work in progress nets to zero for every completed order. Finished goods of an item kept by lot get a lot (the given code or the order number) and an expiry (given, or the earliest among the components' lots). `reverseProduction` undoes both stock moves and any overhead and waste entries. All three are idempotent on their keys and need `manufacturing.produce`. Set `manufacturing.wip_account_id`, and optionally `manufacturing.overhead_account_id` and `manufacturing.waste_account_id`, in settings. Installing `inventory()` and `ledger()` is needed for orders only.
  
  `@pimacore/inventory` exports `inventoryApi`, the internal interface other modules use to record an issue or receipt against their own record and to reverse it.
  
  `explodeBom` is much faster on deep recipes that reuse sub-assemblies: each sub-assembly's needs are worked out once. Results are unchanged. Run `erp.migrate()` after upgrading.

### Patch Changes

- Updated dependencies [fb92254]
- Updated dependencies [4baf641]
- Updated dependencies [235045d]
- Updated dependencies [5e20850]
- Updated dependencies [d38a48b]
- Updated dependencies [52bb6f6]
- Updated dependencies [4c4bf17]
- Updated dependencies [add1fbf]
- Updated dependencies [4baf641]
- Updated dependencies [6896fcf]
- Updated dependencies [3842163]
- Updated dependencies [4baf641]
- Updated dependencies [45bddcd]
- Updated dependencies [bd13530]
  - @pimacore/core@0.2.0
  - @pimacore/storage@0.2.0
  - @pimacore/ledger@0.2.0
  - @pimacore/inventory@0.2.0
  - @pimacore/settings@0.2.0
  - @pimacore/catalog@0.2.0
  - @pimacore/audit@0.2.0
