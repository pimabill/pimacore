# @pimacore/audit

An append-only, hash-verified record of every change in PimaCore and who made it.

## Install

```bash
pnpm add @pimacore/audit
```

Apps normally install `pimacore`. Its `createErp` installs `audit()` for you, because every command must be recorded. Install `@pimacore/audit` on its own for a pack that needs its types.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [],
})
await erp.migrate()

const me = ctx({
  actor: { id: 'u_1', type: 'user' },
  permissions: ['audit.read', 'audit.write', 'audit.verify'],
})

// The built-in modules audit themselves. Record events for your own records too.
await erp.audit.record(me, {
  action: 'order.shipped',
  entityType: 'order',
  entityId: 'order-8812',
  changes: { status: { from: 'packed', to: 'shipped' } },
})

const timeline = await erp.audit.timeline(me, 'order', 'order-8812')
const verified = await erp.audit.verify(me)
```

## What it does

- **Automatic**: every command in every module writes an audit event with the actor, the action, the record and the fields that changed. A command that writes nothing says so, and writes no event.
- **`record`**: add events for your own records, such as an order shipping.
- **`timeline`**: the events of one record, in order.
- **`verify`**: recomputes the hashes and reports an event that was edited, removed or reordered.
- **`anchor`**: stores a Merkle root of the events since the last anchor, so later tampering is detectable.
- **`exportEvents`** and **`partitions`**: hand events to an archive or a regulator, and see how the trail is divided.

## Works with

Every module writes to it. It is the one module `createErp` in `pimacore` always installs.

## Links

- [Commands and audit](https://core.pimabill.com/concepts/commands/)
- [API reference](https://core.pimabill.com/reference/api/audit/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/audit)
- Licence: Apache-2.0
