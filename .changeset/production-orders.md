---
"@pimacore/manufacturing": minor
"@pimacore/inventory": minor
"pimacore": minor
---

Production orders. `manufacturing.planProduction` fixes a recipe version for a run; `completeProduction` takes the components out (lots by the usual picking rules, debited to work in progress) and brings the finished goods in at the components' cost plus overhead, divided over the good quantity, in one step. Waste stays in the goods' cost unless a waste account is set, then it is expensed; work in progress nets to zero for every completed order. Finished goods of an item kept by lot get a lot (the given code or the order number) and an expiry (given, or the earliest among the components' lots). `reverseProduction` undoes both stock moves and any overhead and waste entries. All three are idempotent on their keys and need `manufacturing.produce`. Set `manufacturing.wip_account_id`, and optionally `manufacturing.overhead_account_id` and `manufacturing.waste_account_id`, in settings. Installing `inventory()` and `ledger()` is needed for orders only.

`@pimacore/inventory` exports `inventoryApi`, the internal interface other modules use to record an issue or receipt against their own record and to reverse it.

`explodeBom` is much faster on deep recipes that reuse sub-assemblies: each sub-assembly's needs are worked out once. Results are unchanged. Run `erp.migrate()` after upgrading.
