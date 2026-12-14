---
title: Installation
description: Install PimaCore, connect your database and run the migrations.
---

## Requirements

- Node.js 22.13 or later, Deno 2, or Bun 1.2 or later
- PostgreSQL, MySQL 8.4 or SQLite 3.35+

PimaCore uses only web-standard APIs, so it also runs on Cloudflare Workers and other edge runtimes, wherever your database driver does. `@pimacore/client` runs in browsers and React Native.

## Install

```bash
pnpm add pimacore      # or: npm i, yarn add, bun add, deno add npm:pimacore
# plus the driver you already use: pg, mysql2, better-sqlite3, or a built-in SQLite
```

`pimacore` is the umbrella package: one import path, and it installs the audit and custom-field modules for you. If you want a smaller dependency graph, depend on the individual `@pimacore/*` packages instead.

## Connect your database

Wrap your existing client in an executor from `@pimacore/storage`. The executor tells PimaCore which SQL dialect to speak.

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
| `node:sqlite` (Node and Deno) | `nodeSqliteExecutor(db)` |
| `bun:sqlite` | `sqliteExecutor(new Database(path, { safeIntegers: true }))` |
| Prisma 7 | `prismaExecutor(prisma, dialect)`, see [Using Prisma](../../guides/prisma/) |
| Drizzle | `drizzleExecutor(db, dialect)` from `@pimacore/storage/drizzle`, see [Using Drizzle](../../guides/drizzle/) |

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
