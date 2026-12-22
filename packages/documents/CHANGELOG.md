# @pimacore/documents

## 0.2.2

### Patch Changes

- Updated dependencies [2eaaa53]
  - @pimacore/core@0.2.2
  - @pimacore/approvals@0.2.2
  - @pimacore/audit@0.2.2
  - @pimacore/catalog@0.2.2
  - @pimacore/fields@0.2.2
  - @pimacore/ledger@0.2.2
  - @pimacore/parties@0.2.2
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
  - @pimacore/approvals@0.2.1

## 0.2.0

### Minor Changes

- 4baf641: Drafts can be edited: `documents.updateDraft` (`documents.document.update`) changes a draft's party, dates, lines or metadata and recomputes its totals. A document returned to draft by a rejection can be corrected and submitted again.
  
  A document line can name its own `accountId`. Its amount posts there instead of the posting rule's revenue account (invoices, credit notes) or expense account (bills). Run `erp.migrate()` after upgrading: it adds the column for this.
  
  `addColumnMigration` adds a column to a released table as a new migration step.
- 5e20850: Stock can be valued first-in, first-out. Set `inventory.costing` to `fifo` before the tenant's first stock move (the default stays `moving_average`); after that, changing it is refused with `COSTING_LOCKED`. Under FIFO every receipt is a cost layer, issues take the oldest layers first, the item's value is the sum of its layers, and journals post the value the layers held. A layer part-taken keeps the rounding remainder, and reversals, transfers and counts work layer by layer. Items without lots get hidden layers that `stockByLot` never lists.
  
  Lot values are now always true: a lot's value is never negative and a lot with nothing left holds exactly zero, under both methods. On moving average, whatever a lot cannot give up moves to the item's other lots. `verify` also reports `lot_value_negative` and `lot_value_without_stock`.
  
  Bills can receive lot-tracked items. Bill lines take an optional `lot` and `expiresOn` (also on the invoice builder's lines), passed to the receipt. A lot-tracked line without a lot still fails with `LOT_REQUIRED`, and its fix says to add the lot code.
  
  `@pimacore/settings` lets a module vouch for the keys it owns: `settings.set` asks the module providing `settingGuardApi` before storing a value. Run `erp.migrate()` after upgrading.
- 9ff8e50: Documents can keep a fiscal result. `documents.recordFiscalResult` (permission `documents.fiscal`) stores what an authority answered for a posted document: `pending`, `signed` or `failed`, with the fiscal number, verification code, QR payload, device and error. A failed record can go back to `pending` for a retry; a signed one is final. Every document now returns its records as `fiscal`. A document with a signed record cannot be voided and fails with `DOCUMENT_FISCALISED`; issue a credit note instead. Run `erp.migrate()` after upgrading.

### Patch Changes

- Updated dependencies [fb92254]
- Updated dependencies [4baf641]
- Updated dependencies [235045d]
- Updated dependencies [d38a48b]
- Updated dependencies [52bb6f6]
- Updated dependencies [4c4bf17]
- Updated dependencies [add1fbf]
- Updated dependencies [4baf641]
- Updated dependencies [6896fcf]
- Updated dependencies [4baf641]
  - @pimacore/core@0.2.0
  - @pimacore/storage@0.2.0
  - @pimacore/ledger@0.2.0
  - @pimacore/catalog@0.2.0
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
  - @pimacore/approvals@0.1.0
