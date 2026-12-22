# @pimacore/storage

Database access for PimaCore: executors for PostgreSQL, MySQL and SQLite clients, transaction runners, a portable schema DSL, migrations, tenant-scoped queries, the outbox and gapless number sequences.

## Install

```bash
pnpm add @pimacore/storage
```

Apps normally install `pimacore`, which re-exports the executors, runners, migrations and outbox relay. Install `@pimacore/storage` on its own when you write a pack and need `table`, `col`, `tableMigrations` and `scopedTable`. Add the driver you use: `pg`, `mysql2`, `better-sqlite3`, Prisma 7 or Drizzle.

## Quick start

Wrap a client in an executor, give the kernel a transaction runner so every command is atomic, and deliver the events each command wrote through the outbox relay. The example uses `createErp` from `pimacore`, which wires the storage ports.

```ts
import { DatabaseSync } from 'node:sqlite'
import {
  createErp,
  createOutboxRelay,
  ctx,
  nodeSqliteExecutor,
  nodeSqliteTransactions,
  parties,
} from 'pimacore'
import { expect, it } from 'vitest'

const sqlite = new DatabaseSync(':memory:')
const db = nodeSqliteExecutor(sqlite)

const erp = await createErp({
  db,
  // Every command called on this handle runs in a transaction of its own.
  transactions: nodeSqliteTransactions(sqlite),
  modules: [parties()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })
await erp.parties.create(me, { kind: 'person', displayName: 'Amina Nakato', roles: ['customer'] })

// Every command also wrote an event to the outbox. A relay delivers it after commit.
const delivered: string[] = []
const relay = createOutboxRelay({
  db,
  engine: 'sqlite',
  publish: async (event) => {
    delivered.push(event.type)
  },
})
const run = await relay.runOnce()
```

## What it does

- **Executors**: `pgExecutor`, `mysqlExecutor`, `sqliteExecutor` (better-sqlite3 and `bun:sqlite`), `nodeSqliteExecutor`, `prismaExecutor`, and `drizzleExecutor` from `@pimacore/storage/drizzle`. PimaCore never opens or owns your connection.
- **Transaction runners**: `pgPoolTransactions`, `pgClientTransactions`, `mysqlPoolTransactions`, `sqliteTransactions`, `nodeSqliteTransactions`, `prismaTransactions` and `drizzleTransactions`. Pass one as `transactions` to `createErp` to make commands atomic outside a host transaction.
- **Schema DSL**: describe a table once with `table` and `col`; `tableMigrations` compiles it for each engine. `addColumnMigration` adds a column to a released table.
- **Migrations**: `runMigrations` applies steps in order and checksums every applied step, so an edited step fails loudly. `rollbackMigrations` reverses them. Steps compile for the `full` or `guardless` profile.
- **Tenant scoping**: `scopedTable` and the tenant router keep every query inside one tenant. Tenants can share tables, or live in one schema or database each.
- **Outbox**: every event is written to `pimacore_outbox` in your transaction. `createOutboxRelay` delivers committed events at least once, with retries, backoff and a dead-letter list.
- **Sequences**: `createSequencePort` gives gapless numbers per tenant and series.

## Works with

`@pimacore/core` defines the ports this package implements. Every module's migrations run through it. The `pimacore` umbrella wires it into `createErp`.

## Links

- [Your transaction](https://core.pimabill.com/concepts/transactions/), [migrations and profiles](https://core.pimabill.com/concepts/migrations/), [events and the outbox](https://core.pimabill.com/concepts/events/) and [tenancy](https://core.pimabill.com/concepts/tenancy/)
- [Using Prisma](https://core.pimabill.com/guides/prisma/), [using Drizzle](https://core.pimabill.com/guides/drizzle/) and [writing an adapter](https://core.pimabill.com/guides/writing-an-adapter/)
- [API reference](https://core.pimabill.com/reference/api/storage/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/storage)
- Licence: Apache-2.0
