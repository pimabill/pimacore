---
'pimacore': minor
'@pimacore/core': minor
'@pimacore/storage': minor
'@pimacore/audit': minor
'@pimacore/fields': minor
'@pimacore/ledger': minor
'@pimacore/parties': minor
'@pimacore/catalog': minor
'@pimacore/documents': minor
'@pimacore/payments': minor
'@pimacore/approvals': minor
'@pimacore/settings': minor
'@pimacore/testing': minor
---

First release: an embeddable business core that runs inside the host application's own database transaction, on PostgreSQL, MySQL and SQLite.

- **`pimacore`**: one `createErp` that installs audit and custom fields, wires the outbox and number sequences, and exposes `migrate()`.
- **`@pimacore/core`**: ids, exact `Money`, clock, typed errors with fix hints, permissions, tenancy, and the module registry. State changes run as commands: permission check, input validation, handler, audit and events, inside a savepoint. A command cannot change state without an audit entry. `s` builds typed input schemas with JSON Schema export, and `erp.describe()` lists every command and query.
- **`@pimacore/storage`**: executors for `pg`, `mysql2`, `better-sqlite3` and `node:sqlite`; a portable schema DSL; resumable, checksummed migrations compiled for the `full` or `guardless` profile; tenant-scoped queries; a transactional outbox; and gapless per-tenant number sequences.
- **`@pimacore/ledger`**: chart of accounts, periods with close/reopen and snapshots, idempotent double-entry posting, reversals, versioned posting rules, balances and trial balance.
- **`@pimacore/audit`**: an append-only, hash-verified trail with Merkle anchors or a strict hash chain, plus `verify`, `timeline` and export.
- **`@pimacore/fields`**: typed custom field definitions and values.
- **`@pimacore/parties`**, **`@pimacore/catalog`**, **`@pimacore/settings`**: customers and suppliers with roles, addresses and contacts; items with exact prices; tenant settings.
- **`@pimacore/approvals`**: threshold rules, maker-checker and distinct approvers.
- **`@pimacore/documents`**: invoices with exact-decimal lines and per-line tax, gapless numbering, idempotent issue, approval, posting through versioned rules, and void by reversal.
- **`@pimacore/payments`**: receipts through suspense, plus allocation and unallocation against documents, including partial payments and overpayments.
- **`@pimacore/testing`**: the JSON vector runner and conformance suite.

Requires Node 22.13 or later.
