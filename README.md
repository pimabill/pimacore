# PimaCore

The business core your app shouldn't rebuild.

Parties, documents, a double-entry ledger, payments, approvals, custom fields and an audit trail: embedded in **your** database, posted inside **your** transaction.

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
- **Portable**: PostgreSQL, MySQL and SQLite behind one contract, on Node, Deno and Bun.
- **Audited**: every change produces an append-only, hash-verified event with an actor. Always.
- **Tenant-aware**: shared tables, schema-per-tenant or database-per-tenant, with the same code.
- **Extensible**: packs add capabilities through the same module contract the core uses.

## Status

PimaCore is 0.x: the modules are implemented and tested on PostgreSQL, MySQL and SQLite, and APIs may change in minor releases before 1.0. Pin the version you use.

## Packages

| Package | Purpose |
|---|---|
| `pimacore` | Umbrella: one import path, installs audit and custom fields, runs migrations |
| `@pimacore/core` | Ids, money, clock, errors, permissions, commands, module registry, tenancy |
| `@pimacore/storage` | Executors for pg, mysql2 and SQLite; portable schema; migrations |
| `@pimacore/ledger` | Accounts, journals, periods, balances, trial balance, profit and loss, balance sheet |
| `@pimacore/audit` | Append-only trail with hashing, anchors and verification |
| `@pimacore/fields` | Custom field definitions and typed values |
| `@pimacore/parties` · `catalog` · `documents` · `payments` · `approvals` · `settings` | Business records |
| `@pimacore/testing` | JSON vectors and the conformance runner |

## Documentation

**[core.pimabill.com](https://core.pimabill.com)**

- [Quickstart](https://core.pimabill.com/start/quickstart/): invoice → approve → pay, with books that reconcile
- [Your transaction](https://core.pimabill.com/concepts/transactions/): how PimaCore joins the transaction you own
- [Components](https://core.pimabill.com/components/): shadcn invoice builder, invoice templates, statements and aging, live ([install guide](https://core.pimabill.com/guides/components/))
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
