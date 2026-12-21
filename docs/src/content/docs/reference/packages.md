---
title: Packages
description: What each PimaCore package contains.
---

All packages are ESM and CommonJS, ship TypeScript types, and version together.

| Package | Contents |
|---|---|
| `pimacore` | Umbrella: re-exports `@pimacore/core` and every module factory. Its `createErp` installs audit and custom fields, wires the outbox and number sequences, and adds `migrate()` |
| `@pimacore/core` | `createErp`, `Ctx`, `Money`, ids, clock, `ErpError`, permissions, tenancy, commands and queries, the `s` schema builder, the module contract |
| `@pimacore/storage` | Executors (`pgExecutor`, `mysqlExecutor`, `sqliteExecutor`, `nodeSqliteExecutor`, `prismaExecutor`; `drizzleExecutor` from `@pimacore/storage/drizzle`), transaction runners (`pgPoolTransactions`, `mysqlPoolTransactions`, `sqliteTransactions`, `prismaTransactions`; `drizzleTransactions` from `@pimacore/storage/drizzle`), the portable schema DSL, migrations, tenant-scoped queries, outbox, sequences |
| `@pimacore/ledger` | `ledger()`: accounts, periods, journals, reversals, posting rules, balances, trial balance, profit and loss, balance sheet |
| `@pimacore/audit` | `audit()`: the append-only trail, `verify`, `timeline`, export. Installed automatically by the umbrella |
| `@pimacore/fields` | `fields()`: custom field definitions and typed values. Installed automatically by the umbrella |
| `@pimacore/parties` | `parties()`: organisations and people, roles, addresses, contacts |
| `@pimacore/catalog` | `catalog()`: items and prices |
| `@pimacore/documents` | `documents()`: invoices and bills, tax codes, posting rules, numbering, approval, void, due dates, aging |
| `@pimacore/payments` | `payments()`: receipts and payments, allocation against documents |
| `@pimacore/inventory` | `inventory()`: stock by location at moving-average or FIFO cost; receipts, issues, transfers, counts and reversals posted to the ledger, and stock that follows invoices and bills |
| `@pimacore/manufacturing` | `manufacturing()`: multi-level bills of materials with versions, scrap and units, and exact explosion into raw needs |
| `@pimacore/approvals` | `approvals()`: rules, thresholds, requests, maker-checker decisions |
| `@pimacore/settings` | `settings()`: typed tenant settings |
| `@pimacore/http` | `createHttpHandler`: every public operation over HTTP on web-standard `Request`/`Response`, with an OpenAPI 3.1 document |
| `@pimacore/client` | `createClient`: a typed client for the HTTP API, for browsers and other services. Results arrive with `Money` rebuilt and errors as `ErpError` |
| `@pimacore/ui-core` | Exact money formatting and parsing, calendar dates, TanStack Query options, statements and aging as table rows. Framework-free |
| `@pimacore/invoice` | Invoice builder with live totals that match the server, and a renderer from documents to themeable HTML with built-in and custom templates |
| `@pimacore/testing` | JSON vector runner and the conformance suite, for adapters and packs |

## Module dependencies

Modules declare what they need, and `createErp` installs them in dependency order. It fails with `MODULE_INVALID` when a dependency is missing.

| Module | Needs |
|---|---|
| `documents` | `ledger`, `parties`, `approvals`; `catalog` when lines name items |
| `payments` | `documents`, `ledger`, `parties`; `settings` for configured accounts |
| `inventory` | `ledger`, `catalog`; `documents` unless `fromDocuments: false`; `settings` for configured accounts and the document location |
| `manufacturing` | `catalog` |
| every module | `audit`, which the umbrella always installs |
