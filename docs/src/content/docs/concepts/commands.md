---
title: Commands and audit
description: How PimaCore checks permissions, validates input and records audit, and the command pipeline that enforces it.
---

Every change in PimaCore is permission-checked, validated and recorded in the audit trail. **Commands** are how the kernel makes that structural. Every operation of every built-in module is a command (a change) or a **query** (a read), and the service methods such as `erp.documents.post` are typed shortcuts to them. Each runs through one pipeline:

1. **Permission**: the context must hold the command's permission, or the call fails with `FORBIDDEN`.
2. **Validation**: input is parsed against the command's schema. Unknown fields are rejected, and errors name the failing path (`lines[1].amount`).
3. **Handler**: the module's logic runs inside a savepoint.
4. **Audit**: the change is written to the audit trail, with its actor.
5. **Events**: domain events go to the transactional outbox.

Queries skip steps 3 to 5: they are permission-checked and validated, and write nothing.

A command that would change state without recording an audit entry is refused, so audit is a property of the system rather than a convention each method has to remember. A command that legitimately writes nothing, such as an idempotent replay, says so explicitly. Packs define their operations the same way.

## Calling operations by name

`erp.execute(name, ctx, input)` runs any operation that `erp.describe()` lists, with plain JSON input. It is the entry point for HTTP handlers, RPC and AI agents: money travels as `{ "amount": "118000", "currency": "UGX" }` (minor units as a string) and quantities as decimal strings.

```ts
await erp.execute('documents.document.approve', checkerCtx, { documentId, decision: 'approve' })
```

Some operations are **internal**: only another module may run them, because they are one step of a larger command. Payments settle documents this way, and documents decide their own approval requests. `describe()` marks them with `internal: true`, and calling one directly fails with `FORBIDDEN`. Use the public operation that wraps it, for example `payments.payment.allocate` or `documents.document.approve`.

## Verification

The ledger, documents, payments and audit modules each have a `verify` query that recomputes what the stored data implies and reports any disagreement, for example a document whose paid amount differs from the payments allocated to it.

```ts
await erp.ledger.verify(ctx)     // balanced journals, snapshots match the lines
await erp.documents.verify(ctx)  // totals match lines, status matches amount paid
await erp.payments.verify(ctx)   // allocations add up on both sides
await erp.audit.verify(ctx)      // the trail is complete and untampered

await erp.verify(ctx)            // all of the above: { valid, modules: { ledger: {...}, ... } }
```

A pack joins `erp.verify()` by defining a query named `<module id>.verify` that returns `{ valid, ... }`.

## Context

Every call takes a `Ctx`: the actor, the tenant and the actor's permissions.

```ts
import { ctx, systemActor } from 'pimacore'

const userCtx = ctx({ actor: { id: 'u_42', type: 'user' }, tenantId: 't_acme', permissions: ['ledger.post'] })
const jobCtx = ctx({ actor: systemActor, tenantId: 't_acme', permissions: ['ledger.post'] })
```

There is no anonymous write. Background jobs act as `systemActor`, which is still recorded.

## Permissions

Each module declares its permissions, for example `ledger.post`, `documents.void` and `payments.allocate`. `erp.permissions` lists every permission of the installed modules, so you can build role editors from it. How actors get permissions is up to your application: pass them in `ctx`.

## The audit trail

Audit events are append-only and hash-verified. Each event's hash covers its content, and events are grouped under Merkle anchors (or, in `chained` mode, linked by previous hash).

```ts
const result = await erp.audit.verify(ctx)     // detects edited, deleted, reordered or truncated events
const history = await erp.audit.timeline(ctx, 'document', invoice.id)
```

Configure the trail with `config.audit`:

```ts
await createErp({
  db,
  modules,
  config: {
    audit: {
      mode: 'anchored',  // or 'chained'
      anchorEvery: 1000,
      redact: (changes) => ({ ...changes, email: { from: '***', to: '***' } }),
    },
  },
})
```

`redact` runs before hashing, so personal data never enters the trail.

## Describe

`erp.describe()` returns the installed modules, their permissions and events, and every command and query, with its permission, a one-sentence description and its input as JSON Schema. Use it to generate API docs, forms or tool definitions; skip the operations marked `internal`.

```ts
for (const op of erp.describe().operations.filter((op) => !op.internal)) {
  console.log(op.name, op.kind, op.permission, op.input)
}
```
