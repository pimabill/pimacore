---
title: Your transaction
description: PimaCore joins the transaction your application already owns.
---

PimaCore does not choose when a transaction begins or ends. Your application owns the connection and the transaction, and PimaCore writes inside it. The one exception is a transaction runner you pass in yourself (see [Outside a transaction](#outside-a-transaction)).

## `withTx`

`createErp` takes a default executor, used for migrations and for reads outside a transaction. To write inside a transaction, bind the ERP to it with `withTx`:

```ts
const client = await pool.connect()
try {
  await client.query('begin')
  await client.query('update orders set status = $1 where id = $2', ['invoiced', order.id])

  const tx = erp.withTx(pgExecutor(client))
  const invoice = await tx.documents.issueInvoice(ctx, { /* ... */ })
  await tx.payments.record(ctx, { /* ... */ })

  await client.query('commit')
} catch (error) {
  await client.query('rollback')
  throw error
} finally {
  client.release()
}
```

Every module on `tx` writes through that one client: documents, ledger entries, audit events and outbox events. Either all of them commit with your own rows, or none of them do.

`withTx` is cheap. It returns a new handle bound to the executor and leaves the original untouched, so create one per transaction.

## When a call fails

Treat a failed PimaCore call like any failed statement in your transaction: roll the transaction back, then retry if `error.retryable` is true. On PostgreSQL in particular, a failed statement aborts the rest of the transaction.

Operations defined as commands go further: each runs inside a savepoint, so if it fails, its own writes are undone and your transaction stays usable on every engine.

## Retries

Writes that can race (posting, issuing, allocating) are idempotent by key. When two transactions collide, one wins and the other fails with `RETRYABLE_CONFLICT` (`error.retryable === true`). Roll back and retry the **whole** transaction: the retry replays the winner's result instead of writing twice.

`retryTransaction` does this. Give it a function that begins and finishes the transaction, so every attempt starts from scratch:

```ts
import { retryTransaction } from 'pimacore'

const result = await retryTransaction(() =>
  inTransaction((tx) => erp.withTx(tx).ledger.post(ctx, input)),
)
```

It runs the transaction up to four times in all, with a short pause between attempts, and throws any other error at once. Change the count with `{ attempts }` and the pause with `{ delayMs: (retry) => milliseconds }`.

## Outside a transaction

Calls on the default `erp` handle use the default executor directly. Reads and migrations are fine there. **A command is not atomic there on PostgreSQL and MySQL.** A command needs a transaction to undo its writes, and on those engines the default executor has none: PostgreSQL refuses the savepoint and MySQL drops it at once. A command that fails half-way keeps what it already wrote. For example, an invoice that the stock module refuses stays posted, with no stock move. SQLite is atomic either way.

There are two ways to avoid it.

### Give `createErp` a transaction runner

With `transactions`, every command called on the default handle runs in a transaction of its own: committed when the command succeeds, rolled back when it fails. Each adapter in `@pimacore/storage` has a ready runner for the client it wraps:

```ts
import { createErp, pgPoolTransactions, pgExecutor } from 'pimacore'

const erp = await createErp({
  db: pgExecutor(pool),
  modules: [ledger(), documents()],
  transactions: pgPoolTransactions(pool),
})

await erp.documents.issueInvoice(ctx, input) // all or nothing
```

| Client | Runner |
| --- | --- |
| `pg` `Pool` | `pgPoolTransactions(pool)` |
| `pg` `Client` | `pgClientTransactions(client)` |
| `mysql2` pool | `mysqlPoolTransactions(pool)` |
| `better-sqlite3`, `bun:sqlite` | `sqliteTransactions(db)` |
| `node:sqlite` | `nodeSqliteTransactions(db)` |
| Prisma 7 | `prismaTransactions(prisma, dialect)` |
| Drizzle | `drizzleTransactions(db, dialect)` from `@pimacore/storage/drizzle` |

Each runner takes one connection for the transaction and gives it back on every path, including after an error. Drizzle on `better-sqlite3` has a synchronous `transaction`; use `sqliteTransactions` on the raw database there.

Queries and migrations do not open a transaction. A handle from `withTx` never opens another one: it is already inside yours, and your rollback discards its commands. A runner does not retry. Wrap the call in `retryTransaction` when `error.retryable` is true.

### Refuse commands outside a transaction

With `outsideTransaction: 'refuse'`, a command on the default handle fails with `TRANSACTION_REQUIRED` before it writes anything. Queries and commands on a `withTx` handle work as usual.

```ts
const erp = await createErp({
  db: pgExecutor(pool),
  modules: [ledger(), documents()],
  outsideTransaction: 'refuse',
})

await erp.documents.issueInvoice(ctx, input) // TRANSACTION_REQUIRED
await erp.withTx(tx).documents.issueInvoice(ctx, input) // runs in your transaction
```

The default is `'allow'`, which keeps the behaviour described above. **Use `'refuse'` in production**, or pass `transactions`, so a command can never run outside a transaction by accident. If both are given, the runner is used.

## Locking

Operations that check and then update (allocations, approvals, period changes) take row locks on PostgreSQL and MySQL for the rest of your transaction. Keep transactions short. Number sequences, for example, stay locked until you commit, which is what makes numbering gapless.
