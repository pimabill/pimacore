---
title: Introduction
description: What pimacore is, what it isn't, and when to use it.
---

pimacore is a TypeScript library that gives your application a correct business core: parties, items, documents, a double-entry ledger, payments, approvals, custom fields and an audit trail.

It is **embedded**, not hosted. You give pimacore a database client, and it reads and writes tables in your own database, inside the transactions your application already opens. There is no separate service to deploy and no data to synchronise.

## What you get

| Module | What it does |
|---|---|
| Ledger | Chart of accounts, periods with close and reopen, idempotent double-entry posting, reversals, balances and trial balance |
| Documents | Invoices and bills with exact-decimal lines, per-line tax, gapless numbering, approval and posting |
| Payments | Receipts and payments through suspense, allocated against documents, including partial payments and overpayments |
| Approvals | Threshold rules, maker-checker and distinct approvers |
| Parties, catalog, settings | Customers and suppliers, items with prices, tenant settings |
| Audit | An append-only, hash-verified trail of every change, with verification |
| Fields | Typed custom fields on any record |

## Principles

- **Your transaction, your database.** pimacore never begins, commits or rolls back. It joins the transaction you hand it.
- **Correct by construction.** Every state change runs through one pipeline that checks permissions, validates input, and records audit. Journals always balance. Money is never a float.
- **Same behaviour on every engine.** PostgreSQL, MySQL and SQLite pass the same conformance suite, with and without database-level guards.
- **Explicit over clever.** Posting rules have no silent defaults, errors say how to fix them, and retries are safe because every write is idempotent.

## When to use it

Use pimacore when your product records money or business documents, such as SaaS billing, marketplaces, POS, school or clinic management, or vertical ERPs, and you want an accountant-grade core without building one or adopting a separate ERP.

It is not a UI, a hosted accounting product, or a tax engine for a specific country. Those belong in your app or in packs.

:::note[Status]
pimacore is pre-release. APIs may change before 1.0.
:::
