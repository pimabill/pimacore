---
title: Installation
description: Install pimacore, connect your database and run the migrations.
---

## Requirements

- Node.js 22.13 or later
- PostgreSQL, MySQL 8.4 or SQLite 3.35+

## Install

:::caution[Not yet on npm]
pimacore is pre-release and not yet published. To try it today, clone [the repository](https://github.com/pimabill/pimacore), run `pnpm install`, and use the workspace packages, or run the quickstart example. The commands below are what installation will look like after the first release.
:::

```bash
pnpm add pimacore
# plus the driver you already use: pg, mysql2, better-sqlite3, or node:sqlite (built in)
```

`pimacore` is the umbrella package: one import path, and it installs the audit and custom-field modules for you. If you want a smaller dependency graph, depend on the individual `@pimacore/*` packages instead.

## Connect your database

Wrap your existing client in an executor from `@pimacore/storage`. The executor tells pimacore which SQL dialect to speak.

```ts
import { createErp, ledger, parties, documents } from 'pimacore'
import { pgExecutor } from '@pimacore/storage'
import { Pool } from 'pg'

const pool = new Pool({ connectionString: process.env.DATABASE_URL })

export const erp = await createErp({
  db: pgExecutor(pool),
  modules: [ledger(), parties(), documents()],
})
```

| Driver | Executor |
|---|---|
| `pg` (`Pool` or `PoolClient`) | `pgExecutor(client)` |
| `mysql2` (connection or pool connection) | `mysqlExecutor(connection)` |
| `better-sqlite3` | `sqliteExecutor(db)` |
| `node:sqlite` | `nodeSqliteExecutor(db)` |

Any other client works through a small [adapter](../../guides/writing-an-adapter/).

## Run the migrations

```ts
await erp.migrate()
```

`migrate()` creates and upgrades the tables of every installed module. It is idempotent, so running it on every deploy is safe, and a step that fails halfway resumes on the next run. See [Migrations and profiles](../../concepts/migrations/).

## Make your first call

Every call takes a context: who is acting, for which tenant, and with which permissions.

```ts
import { ctx, Money } from 'pimacore'

const context = ctx({
  actor: { id: user.id, type: 'user' },
  tenantId: user.tenantId,
  permissions: user.permissions,
})

const cash = await erp.ledger.createAccount(context, {
  code: '1010',
  name: 'Bank',
  type: 'asset',
  normalBalance: 'debit',
  currency: 'USD',
})
```

Next: the [quickstart](../quickstart/) walks through a complete invoice-to-payment flow.
