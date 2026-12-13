---
title: Using Prisma
description: Run PimaCore inside your Prisma transactions on PostgreSQL, MySQL or SQLite.
---

PimaCore works with Prisma 7 and its driver adapters. Your Prisma models and PimaCore's tables live in the same database, and a Prisma interactive transaction covers both.

## Connect

Wrap the Prisma client in `prismaExecutor` and name the database it talks to:

```ts
import { PrismaPg } from '@prisma/adapter-pg'
import { prismaExecutor } from '@pimacore/storage'
import { createErp, documents, ledger, parties } from 'pimacore'
import { PrismaClient } from './generated/prisma/client'

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
})

const erp = await createErp({
  db: prismaExecutor(prisma, 'postgres'),
  modules: [ledger(), parties(), documents()],
})
await erp.migrate()
```

The dialect is `'postgres'`, `'mysql'` (also MariaDB) or `'sqlite'`.

### MySQL and MariaDB

Create the adapter with the text protocol:

```ts
import { PrismaMariaDb } from '@prisma/adapter-mariadb'

const adapter = new PrismaMariaDb(config, { useTextProtocol: true })
```

Every PimaCore command runs in a savepoint, and MySQL refuses savepoints sent as prepared statements. Without this option, the first command fails with an `INVALID_INPUT` error whose `fix` says the same.

### SQLite

```ts
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'

const adapter = new PrismaBetterSqlite3({ url: 'file:./app.db' })
```

## Write in one transaction

Inside `prisma.$transaction`, pass the transaction client to `erp.withTx`:

```ts
await prisma.$transaction(async (tx) => {
  const order = await tx.order.create({ data: { reference: 'ORD-1042' } })
  const core = erp.withTx(prismaExecutor(tx, 'postgres'))

  const invoice = await core.documents.createDraft(ctx, 'invoice', {
    partyId: order.customerPartyId,
    currency: 'UGX',
    occurredOn: '2026-02-01',
    idempotencyKey: `order:${order.id}`,
    lines: [{ description: 'Tuition', quantity: '1', unitPrice: Money.of(1_500_000n, 'UGX') }],
  })
  await core.documents.post(ctx, invoice.id)
})
```

The order, the invoice and its journal commit together. If anything in the callback throws, Prisma rolls all of it back.

When a PimaCore command is refused inside the transaction (for example `PERIOD_CLOSED`), only that command's writes are undone. You can catch the error and carry on, or let it propagate and roll everything back.

## Keep PimaCore's tables out of Prisma Migrate

`prisma migrate dev` treats tables that are not in `schema.prisma` as drift and offers to reset the database, which would delete your ledger. Put PimaCore's tables in a schema of their own so Prisma never sees them:

```ts
import { createErp, inSchema } from 'pimacore'

const db = prismaExecutor(prisma, 'postgres')
await prisma.$executeRawUnsafe('create schema if not exists pimacore')

const erp = await createErp({ db, modules, tenancy: inSchema(db, 'pimacore') })
await erp.migrate('pimacore')
```

On MySQL, `inSchema` names a database on the same server (`create database if not exists pimacore`). The connection user needs rights on both. Writes stay in your Prisma transaction either way, because every statement is schema-qualified.

Run `erp.migrate('pimacore')` on deploy, next to `prisma migrate deploy`.

## Things to know

- Give long transactions enough time: Prisma's interactive transactions time out after 5 seconds by default (`prisma.$transaction(fn, { timeout: 15_000 })`).
- Retry the whole `$transaction` when an error has `retryable: true`.
- Read PimaCore's tables with `$queryRaw` for reports. Write through PimaCore only.
