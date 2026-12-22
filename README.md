# PimaCore

Ledger, invoicing and payments for TypeScript, embedded in your app.

Parties, documents, a double-entry ledger, payments, approvals, custom fields and an audit trail: embedded in **your** database, posted inside **your** transaction. PostgreSQL, MySQL or SQLite; Node.js, Deno, Bun or edge; any framework.

```ts
import { createErp, ledger, parties, documents, Money } from 'pimacore'
import { pgExecutor } from '@pimacore/storage'
import { pool, withTransaction } from './db'

const erp = await createErp({
  db: pgExecutor(pool),
  modules: [ledger(), parties(), documents()],
})
await erp.migrate()

await withTransaction(pool, async (client) => {
  await client.query('insert into orders (id, total_minor) values ($1, $2)', [order.id, order.total])

  await erp.withTx(pgExecutor(client)).documents.issueInvoice(ctx, {
    partyId: customer.id,
    currency: 'UGX',
    idempotencyKey: `order-${order.id}`,
    lines: [
      { description: 'Consulting', quantity: '1', unitPrice: Money.fromDecimal('100000', 'UGX'), taxCode: 'VAT18' },
    ],
  })
})
```

`withTransaction` is your own helper: `BEGIN`, run the callback, `COMMIT`, or `ROLLBACK` on a throw. If it rolls back, the invoice and its ledger entries disappear with the order row. PimaCore never owns the connection, the transaction or the commit.

## Why

Every business system rebuilds the same records and money logic, slightly differently and slightly wrong. PimaCore does it once, the way an accountant expects, and keeps the data in your own database.

- **Atomic**: the ledger posts in your transaction. No sidecar service, no two-phase dance.
- **Any stack**: PostgreSQL, MySQL and SQLite through `pg`, `mysql2`, `better-sqlite3`, `node:sqlite`, `bun:sqlite`, Prisma 7 or Drizzle. Node.js, Deno, Bun and edge runtimes. The HTTP handler takes a `Request` and returns a `Response`, so it mounts in Hono, Next.js, Bun, Deno, Workers or any framework that speaks fetch.
- **Exact**: money is a `bigint` in minor units, journals must balance, totals in the UI match what posts.
- **Audited**: every change produces an append-only, hash-verified event with an actor. Always.
- **Tenant-aware**: shared tables, schema-per-tenant or database-per-tenant, with the same code.
- **Extensible**: packs add capabilities through the same module contract the core uses.

## What's included

**Modules**: ledger, documents (invoices and bills), payments, inventory, manufacturing, approvals, parties, catalog, audit, custom fields and settings. Install only the ones you need.

**Reports**: trial balance, profit and loss and balance sheet from the ledger; receivables and payables aging from documents.

**Interfaces**:

- an HTTP API with an OpenAPI 3.1 document (`@pimacore/http`) and a typed client for it (`@pimacore/client`);
- an invoice builder and renderer with themeable, tenant-editable templates that print or save as PDF (`@pimacore/invoice`);
- framework-free formatting, parsing and table models (`@pimacore/ui-core`);
- [shadcn components](https://core.pimabill.com/components/) for the invoice builder, invoice preview, money input, statements and aging.

## What's new

- **Units of measure**: count an item in bags, boxes or grams while stock stays in one base unit, with exact conversion.
- **Stock lots and expiry**: track items by lot, or by lot with an expiry date; issues pick first-expired-first-out and never take an expired lot by accident.
- **FIFO costing**: value stock first-in, first-out as well as at moving average.
- **Stock shortfalls**: accept a sale past stock, such as from an offline till, record the shortfall, and settle it when the next receipt arrives.
- **Bills of materials**: versioned recipes with sub-assemblies, units and scrap, and an exact list of the raw components a quantity needs.
- **Production orders**: take components out and bring finished goods in at their true cost, with waste, overhead and lots.
- **Fiscal results**: keep what a tax authority answered for a posted document, for EFRIS and similar systems.
- **Atomic commands**: give `createErp` a transaction runner and each command is atomic even when your code has no transaction open.

## Status

PimaCore is 0.x: the modules are implemented and tested on PostgreSQL, MySQL and SQLite, and APIs may change in minor releases before 1.0. Pin the version you use.

## Packages

| Package | Purpose |
|---|---|
| `pimacore` | Umbrella: one import path, installs audit and custom fields, runs migrations |
| `@pimacore/core` | Ids, money, clock, errors, permissions, commands, module registry, tenancy |
| `@pimacore/storage` | Executors for pg, mysql2, SQLite, Prisma and Drizzle; portable schema; migrations; outbox |
| `@pimacore/ledger` | Accounts, journals, periods, balances, trial balance, profit and loss, balance sheet |
| `@pimacore/audit` | Append-only trail with hashing, anchors and verification |
| `@pimacore/fields` | Custom field definitions and typed values |
| `@pimacore/documents` | Invoices and bills, tax codes, numbering, approval, aging |
| `@pimacore/payments` | Receipts and payments, allocated against documents |
| `@pimacore/inventory` | Stock by location with units, lots and expiry, moving-average or FIFO cost and shortfalls, posted to the ledger and moved by invoices and bills |
| `@pimacore/manufacturing` | Bills of materials and production orders that turn components into finished goods at their true cost |
| `@pimacore/parties` · `catalog` · `approvals` · `settings` | Customers and suppliers, items, approval rules, tenant settings |
| `@pimacore/http` | Every public operation over HTTP, with an OpenAPI document |
| `@pimacore/client` | Typed client for the HTTP API |
| `@pimacore/invoice` | Invoice builder with exact totals, and themeable HTML templates |
| `@pimacore/ui-core` | Money formatting and parsing, dates, query options, report rows |
| `@pimacore/testing` | JSON vectors and the conformance runner |

## Documentation

**[core.pimabill.com](https://core.pimabill.com)**

- [Quickstart](https://core.pimabill.com/start/quickstart/): invoice → approve → pay, with books that reconcile
- [Your transaction](https://core.pimabill.com/concepts/transactions/): how PimaCore joins the transaction you own
- [Components](https://core.pimabill.com/components/): shadcn invoice builder, invoice templates, statements and aging, live ([install guide](https://core.pimabill.com/guides/components/))
- [Inventory](https://core.pimabill.com/guides/inventory/) and [bills of materials and production](https://core.pimabill.com/guides/manufacturing/): stock, lots, costing and production orders
- [Writing a pack](https://core.pimabill.com/guides/writing-a-pack/): add your own module
- [API reference](https://core.pimabill.com/reference/api/readme/)

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm lint
pnpm docs:dev   # docs site on localhost
```

Requires Node 22.13+ and pnpm 12.

Apache-2.0. See [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md).
