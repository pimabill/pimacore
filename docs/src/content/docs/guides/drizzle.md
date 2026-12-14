---
title: Using Drizzle
description: Run PimaCore inside your Drizzle transactions on PostgreSQL, MySQL or SQLite.
---

PimaCore works with Drizzle ORM 0.44 and later. Your Drizzle tables and PimaCore's tables live in the same database, and a Drizzle transaction covers both.

## Connect

Install `drizzle-orm` next to PimaCore, wrap the Drizzle database in `drizzleExecutor`, and name the database it talks to:

```ts
import { drizzle } from 'drizzle-orm/node-postgres'
import { drizzleExecutor } from '@pimacore/storage/drizzle'
import { createErp, documents, ledger, parties } from 'pimacore'

const db = drizzle(process.env.DATABASE_URL)

const erp = await createErp({
  db: drizzleExecutor(db, 'postgres'),
  modules: [ledger(), parties(), documents()],
})
await erp.migrate()
```

The dialect is `'postgres'`, `'mysql'` (also MariaDB) or `'sqlite'`. On PostgreSQL, node-postgres and postgres.js both work. On MySQL, use `drizzle-orm/mysql2`.

## Write in one transaction

Inside `db.transaction`, pass the transaction to `erp.withTx`:

```ts
await db.transaction(async (tx) => {
  const [order] = await tx.insert(orders).values({ reference: 'ORD-1042' }).returning()
  const core = erp.withTx(drizzleExecutor(tx, 'postgres'))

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

The order, the invoice and its journal commit together. If anything in the callback throws, Drizzle rolls all of it back.

When a PimaCore command is refused inside the transaction (for example `PERIOD_CLOSED`), only that command's writes are undone. You can catch the error and carry on, or let it propagate and roll everything back.

## SQLite

Read integers as `bigint`, so amounts never lose precision:

```ts
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'

const client = new Database('app.db')
client.defaultSafeIntegers(true)
const db = drizzle({ client })
```

Drizzle's better-sqlite3 transactions are synchronous, and PimaCore's calls are not. Open the transaction yourself:

```ts
import { sql } from 'drizzle-orm'

db.run(sql`begin`)
try {
  await erp.withTx(drizzleExecutor(db, 'sqlite')).documents.post(ctx, invoiceId)
  db.run(sql`commit`)
} catch (error) {
  db.run(sql`rollback`)
  throw error
}
```

## Things to know

- `drizzle-kit generate` compares only your schema files, so PimaCore's tables never appear in your migrations. If you use `drizzle-kit push`, set `tablesFilter` (or `schemaFilter` on PostgreSQL) so it leaves PimaCore's tables alone. Run `erp.migrate()` on deploy, next to `drizzle-kit migrate`.
- Retry the whole transaction when an error has `retryable: true`. `retryTransaction` does this for you (see [Your transaction](../../concepts/transactions/#retries)).
- Read PimaCore's tables with `db.execute(sql...)` for reports. Write through PimaCore only.
