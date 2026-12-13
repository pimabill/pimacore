---
title: Your transaction
description: pimacore joins the transaction your application already owns.
---

pimacore never opens, commits or rolls back a transaction. Your application owns the connection and the transaction, and pimacore writes inside it.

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

Treat a failed pimacore call like any failed statement in your transaction: roll the transaction back, then retry if `error.retryable` is true. On PostgreSQL in particular, a failed statement aborts the rest of the transaction.

Operations defined as commands go further: each runs inside a savepoint, so if it fails, its own writes are undone and your transaction stays usable on every engine.

## Retries

Writes that can race (posting, issuing, allocating) are idempotent by key. When two transactions collide, one wins and the other fails with `RETRYABLE_CONFLICT` (`error.retryable === true`). Roll back and retry the **whole** transaction: the retry replays the winner's result instead of writing twice.

```ts
for (let attempt = 1; ; attempt++) {
  try {
    return await inTransaction((tx) => erp.withTx(tx).ledger.post(ctx, input))
  } catch (error) {
    if (!isErpError(error) || !error.retryable || attempt === 3) throw error
  }
}
```

## Outside a transaction

Calls on the default `erp` handle use the default executor directly. That is fine for reads, for migrations and for single writes in development. In production, use `withTx` for any write that must commit together with something else.

## Locking

Operations that check and then update (allocations, approvals, period changes) take row locks on PostgreSQL and MySQL for the rest of your transaction. Keep transactions short. Number sequences, for example, stay locked until you commit, which is what makes numbering gapless.
