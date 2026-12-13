---
title: Events and the outbox
description: React to domain events inside the transaction, or deliver them to other systems after commit.
---

Commands emit domain events such as `document.posted`, `payment.allocated` and `party.created`. Each module lists the events it emits in `erp.describe().modules[].events`. There are two ways to consume them.

## Inside the transaction

A module can handle an event in the same transaction as the command that emitted it. Use this when the reaction must commit or roll back with the change, for example keeping a projection table in step.

```ts
import { defineModule } from 'pimacore'

export function invoiceStats() {
  return defineModule({
    id: 'invoice_stats',
    version: '0.1.0',
    listensTo: ['document.posted'],
    on: {
      'document.posted': async (cx, event) => {
        // write with your own store, then record what changed
        cx.audit({ action: 'invoice_stats.updated', entityType: 'invoice_stats', entityId: String(event.payload.documentId), changes: {} })
      },
    },
    services: {},
  })
}
```

- Handlers run right after the emitting command has written its audit and outbox entries, inside its savepoint.
- A handler follows the same rule as a command: it records an audit entry with `cx.audit`, or calls `cx.unchanged(reason)` when it writes nothing.
- If a handler throws, the emitting command fails and none of its writes are kept.
- A handler may emit events of its own, and their handlers run in turn. A chain more than 8 deep is refused as a loop.
- Every event in `on` must also be listed in `listensTo`, and some installed module must emit it.

## After commit, through the outbox

Every event is also written to the `pimacore_outbox` table in your transaction, so it exists only if your transaction commits. A relay reads committed events and delivers them to a queue, a webhook or another service.

```ts
import { createOutboxRelay } from 'pimacore'

const relay = createOutboxRelay({
  db: pgExecutor(pool),          // a connection outside any transaction
  engine: 'postgres',
  publish: async (event) => {
    await queue.send(event.type, event, { deduplicationId: event.id })
  },
})

setInterval(() => relay.runOnce().catch(console.error), 1000)
```

- **At least once.** An event can be delivered more than once, for example when the process stops after publishing but before recording it. Make receivers idempotent on `event.id`.
- **Order.** Each run publishes due events in the order they were created.
- **Retries.** A failed publish is retried after a backoff (1 second, doubling to at most an hour, by default). After `maxAttempts` failures (default 10) the event is set aside: `relay.dead()` lists such events and `relay.retry(tenantId, eventId)` puts one back in the queue.
- **Several relays.** Relays can run side by side. Each event is claimed by one relay at a time; a claim lapses after `leaseMs` (default 5 minutes) in case that relay stopped mid-publish.
- **Tenancy.** A relay serves every tenant in the database it is given. With schema-per-tenant placement, pass `schema`; with a database per tenant, run one relay per database.
