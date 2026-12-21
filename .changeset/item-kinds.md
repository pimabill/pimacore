---
"@pimacore/catalog": minor
"@pimacore/inventory": patch
---

Catalog items have a `kind`: `'goods'` (the default) or `'service'`. Create, update and list take it, and `catalog.item.list` can return only one kind. Inventory refuses to track a service, which has no stock. Run `erp.migrate()` after upgrading: existing items become goods.
