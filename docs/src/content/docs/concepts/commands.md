---
title: Commands and audit
description: How pimacore checks permissions, validates input and records audit, and the command pipeline that enforces it.
---

Every change in pimacore is permission-checked, validated and recorded in the audit trail. **Commands** are how the kernel makes that structural: an operation defined as a command (or a read, defined as a **query**) runs through one pipeline:

1. **Permission**: the context must hold the command's permission, or the call fails with `FORBIDDEN`.
2. **Validation**: input is parsed against the command's schema. Unknown fields are rejected, and errors name the failing path (`lines[1].amount`).
3. **Handler**: the module's logic runs inside a savepoint.
4. **Audit**: the change is written to the audit trail, with its actor.
5. **Events**: domain events go to the transactional outbox.

A command that would change state without recording an audit entry is refused, so audit is a property of the system rather than a convention each method has to remember. Packs define their operations as commands, and the built-in modules are moving onto the same pipeline.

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

`erp.describe()` returns the installed modules, their permissions and events, and every operation defined as a command or query, with its permission and its input as JSON Schema. Use it to generate API docs, forms or tool definitions.

```ts
for (const op of erp.describe().operations) {
  console.log(op.name, op.kind, op.permission, op.input)
}
```
