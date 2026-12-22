# pimacore

## 0.2.2

### Patch Changes

- Updated dependencies [2eaaa53]
  - @pimacore/core@0.2.2
  - @pimacore/approvals@0.2.2
  - @pimacore/audit@0.2.2
  - @pimacore/catalog@0.2.2
  - @pimacore/documents@0.2.2
  - @pimacore/fields@0.2.2
  - @pimacore/inventory@0.2.2
  - @pimacore/ledger@0.2.2
  - @pimacore/manufacturing@0.2.2
  - @pimacore/parties@0.2.2
  - @pimacore/payments@0.2.2
  - @pimacore/settings@0.2.2
  - @pimacore/storage@0.2.2

## 0.2.1

### Patch Changes

- 8fb90b6: Every package now has a README for its npm page: what it does, how to install it, a quick start that runs as written, what it works with, and links to the guide and API reference. The root README lists every module and what is new in this release.
- Updated dependencies [8fb90b6]
  - @pimacore/core@0.2.1
  - @pimacore/storage@0.2.1
  - @pimacore/audit@0.2.1
  - @pimacore/fields@0.2.1
  - @pimacore/ledger@0.2.1
  - @pimacore/parties@0.2.1
  - @pimacore/catalog@0.2.1
  - @pimacore/documents@0.2.1
  - @pimacore/payments@0.2.1
  - @pimacore/inventory@0.2.1
  - @pimacore/manufacturing@0.2.1
  - @pimacore/approvals@0.2.1
  - @pimacore/settings@0.2.1

## 0.2.0

### Minor Changes

- fb92254: Commands called outside a transaction can now be atomic. `createErp({ transactions })` runs each command on the default handle in a transaction of its own, and `createErp({ outsideTransaction: 'refuse' })` fails such a command with the new `TRANSACTION_REQUIRED` error before it writes anything. Without either, a command that fails half-way on PostgreSQL or MySQL still keeps what it wrote, as before. `@pimacore/storage` adds ready runners: `pgPoolTransactions`, `pgClientTransactions`, `mysqlPoolTransactions`, `sqliteTransactions`, `nodeSqliteTransactions`, `prismaTransactions`, and `drizzleTransactions` from `@pimacore/storage/drizzle`.
- bbe88e1: New `@pimacore/manufacturing` module: multi-level bills of materials. `manufacturing.createBom` adds a version of an item's recipe, with components in any of their units and a scrap percent per line; `manufacturing.activateBom` makes it the item's one active version. A version that would contain itself at any depth is refused with `BOM_CYCLE`. `manufacturing.explodeBom` returns the raw components a quantity needs in base units, with sub-assemblies expanded and scrap applied. The umbrella package exports `manufacturing` and `BOM_CYCLE`. Run `erp.migrate()` after adding the module.
- 9ff8e50: Documents can keep a fiscal result. `documents.recordFiscalResult` (permission `documents.fiscal`) stores what an authority answered for a posted document: `pending`, `signed` or `failed`, with the fiscal number, verification code, QR payload, device and error. A failed record can go back to `pending` for a retry; a signed one is final. Every document now returns its records as `fiscal`. A document with a signed record cannot be voided and fails with `DOCUMENT_FISCALISED`; issue a credit note instead. Run `erp.migrate()` after upgrading.
- d38a48b: New `@pimacore/inventory` module: stock by location at moving-average cost. Receipts, issues, transfers, counts and reversals are posted to the ledger in the same transaction. Posted and voided invoices and bills move the stock of tracked items. Quantities are exact to six decimal places. `inventory.verify` reconciles stock value to the inventory account. The umbrella package exports `inventory` and `INSUFFICIENT_STOCK`.
  
  The ledger's internal API, used by other modules, adds `balanceAsOf`.
- 3842163: Production orders. `manufacturing.planProduction` fixes a recipe version for a run; `completeProduction` takes the components out (lots by the usual picking rules, debited to work in progress) and brings the finished goods in at the components' cost plus overhead, divided over the good quantity, in one step. Waste stays in the goods' cost unless a waste account is set, then it is expensed; work in progress nets to zero for every completed order. Finished goods of an item kept by lot get a lot (the given code or the order number) and an expiry (given, or the earliest among the components' lots). `reverseProduction` undoes both stock moves and any overhead and waste entries. All three are idempotent on their keys and need `manufacturing.produce`. Set `manufacturing.wip_account_id`, and optionally `manufacturing.overhead_account_id` and `manufacturing.waste_account_id`, in settings. Installing `inventory()` and `ledger()` is needed for orders only.
  
  `@pimacore/inventory` exports `inventoryApi`, the internal interface other modules use to record an issue or receipt against their own record and to reverse it.
  
  `explodeBom` is much faster on deep recipes that reuse sub-assemblies: each sub-assembly's needs are worked out once. Results are unchanged. Run `erp.migrate()` after upgrading.
- bd13530: Sales can be accepted past stock and the shortage flagged, for tills that sell offline. `inventory.stock.issue` and `inventory.stock.transfer` take `shortfall: 'reject' | 'record'`; `'reject'` (the default) behaves as before. With `'record'`, what is in stock is taken by the usual rules and the rest becomes a shortfall: a separate record valued at the item's current cost, booked to cost of sale against the new stock shortfall clearing account (`inventory.shortfall_clearing_account_id`), so lots, layers and balances never go negative. The next receipt of the item at that location settles open shortfalls oldest first, books the difference from the estimate to cost of sale, and stocks the rest; bills and production orders settle them too. `erp.inventory.shortfalls.list` shows them, and `shortfalls.writeOff` (permission `inventory.write_off`, account `inventory.shortage_account_id`) gives up on one. `inventory.shortfall.recorded`, `inventory.shortfall.settled` and `inventory.shortfall.written_off` are emitted. Reversing a move undoes its shortfalls and settlements, and `verify` reports `shortfall_mismatch` when the clearing account disagrees with the open shortfalls. Set `inventory.document_shortfall` to `record` to let invoices sell past stock the same way. Run `erp.migrate()` after upgrading.

### Patch Changes

- Updated dependencies [fb92254]
- Updated dependencies [bbe88e1]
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
- Updated dependencies [1962749]
- Updated dependencies [3842163]
- Updated dependencies [4baf641]
- Updated dependencies [45bddcd]
- Updated dependencies [bd13530]
  - @pimacore/core@0.2.0
  - @pimacore/storage@0.2.0
  - @pimacore/manufacturing@0.2.0
  - @pimacore/documents@0.2.0
  - @pimacore/ledger@0.2.0
  - @pimacore/inventory@0.2.0
  - @pimacore/settings@0.2.0
  - @pimacore/catalog@0.2.0
  - @pimacore/payments@0.2.0
  - @pimacore/parties@0.2.0
  - @pimacore/approvals@0.2.0
  - @pimacore/audit@0.2.0
  - @pimacore/fields@0.2.0

## 0.1.0

### Minor Changes

- bef77dd: First release: an embeddable business core that runs inside the host application's own database transaction, on PostgreSQL, MySQL and SQLite.
  
  - **`pimacore`**: one `createErp` that installs audit and custom fields, wires the outbox and number sequences, and exposes `migrate()`.
  - **`@pimacore/core`**: ids, exact `Money`, clock, typed errors with fix hints, permissions, tenancy, and the module registry, with tenant placement in shared tables, a named schema (`inSchema`), or per tenant. Commands: permission check, input validation, handler, audit and events, inside a savepoint; a command cannot change state without an audit entry. Every operation of every built-in module is a command or query. `s` builds typed input schemas with JSON Schema export (money accepts its JSON form), `erp.describe()` lists every operation, and `erp.execute(name, ctx, input)` runs one by name for HTTP handlers and agents. Modules reach each other through typed internal APIs; internal operations cannot be called directly. Modules can handle each other's events inside the emitting transaction (`on`), and `erp.verify()` runs every module's consistency check.
  - **`@pimacore/storage`**: executors for `pg`, `mysql2`, `better-sqlite3`, `bun:sqlite`, `node:sqlite` and Prisma 7 (`prismaExecutor`, inside `prisma.$transaction`); a portable schema DSL; resumable, checksummed migrations compiled for the `full` or `guardless` profile, into the default schema or a named one; tenant-scoped queries; a transactional outbox with a relay that delivers committed events with retries, backoff and dead-lettering; and gapless per-tenant number sequences.
  - **`@pimacore/ledger`**: chart of accounts, periods with close/reopen and snapshots, idempotent double-entry posting, reversals, versioned posting rules, balances, trial balance, profit and loss, balance sheet and `verify`.
  - **`@pimacore/audit`**: an append-only, hash-verified trail with Merkle anchors or a strict hash chain, plus `verify`, `timeline` and export.
  - **`@pimacore/fields`**: typed custom field definitions and values.
  - **`@pimacore/parties`**, **`@pimacore/catalog`**, **`@pimacore/settings`**: customers and suppliers with roles, addresses and contacts; items with exact prices; tenant settings.
  - **`@pimacore/approvals`**: threshold rules, maker-checker, distinct approvers, cancellation and listing.
  - **`@pimacore/documents`**: invoices, bills, credit notes and receipts with exact-decimal lines, per-line tax and stored metadata; an explicit status lifecycle; posting refused until a covered document is approved (`documents.document.approve`); numbering, gapless where configured (numbers assigned at posting); idempotent issue; posting through versioned rules; void by reversal; due dates and receivables and payables aging; and `verify`.
  - **`@pimacore/payments`**: receipts and payments through suspense, allocation and unallocation against documents, including partial payments and overpayments, and `verify`.
  - **`@pimacore/http`**: one web-standard `(Request) => Response` handler that exposes every public operation as `POST /{operation}`, runs each command in a transaction you provide (retrying retryable conflicts), maps error codes to HTTP statuses, and serves an OpenAPI 3.1 document. Works in Hono, Next.js, Bun, Deno, Cloudflare Workers and Node.
  - **`@pimacore/client`**: a typed client for the HTTP API. Operation names, inputs and results are typed from `PimaCoreOperations` (or a module's own operation type); `Money` is rebuilt from JSON and failures throw the server's `ErpError`.
  - **`@pimacore/ui-core`**: framework-free building blocks for interfaces: exact money formatting and parsing in any locale, calendar dates, query and mutation options for TanStack Query, and the financial statements and aging report as table rows.
  - **`@pimacore/invoice`**: an invoice builder (draft, reducer, live totals computed exactly as the server computes them, issues per field, the create request, and a preview of the draft as a document) and a renderer from any document to print-ready HTML, with `classic` and `modern` templates, themes, labels for any language, and templates of your own in code or as safe, tenant-editable text.
  - **`@pimacore/testing`**: the JSON vector runner and conformance suite.
  
  Runs on Node 22.13 or later, Deno 2 and Bun 1.2 or later, using only web-standard APIs.

### Patch Changes

- Updated dependencies [bef77dd]
  - @pimacore/core@0.1.0
  - @pimacore/storage@0.1.0
  - @pimacore/audit@0.1.0
  - @pimacore/fields@0.1.0
  - @pimacore/ledger@0.1.0
  - @pimacore/parties@0.1.0
  - @pimacore/catalog@0.1.0
  - @pimacore/documents@0.1.0
  - @pimacore/payments@0.1.0
  - @pimacore/approvals@0.1.0
  - @pimacore/settings@0.1.0
