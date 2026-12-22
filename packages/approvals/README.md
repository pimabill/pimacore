# @pimacore/approvals

Approval rules and requests with thresholds and maker-checker: the person who asks cannot be the person who approves.

## Install

```bash
pnpm add @pimacore/approvals
```

Apps normally install `pimacore`, which re-exports `approvals()`. Install `@pimacore/approvals` on its own for a library or pack that opens approval requests.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { approvals, createErp, ctx, Money, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [approvals()],
})
await erp.migrate()

const maker = ctx({ actor: { id: 'u_maker', type: 'user' }, permissions: erp.permissions })
const checker = ctx({ actor: { id: 'u_checker', type: 'user' }, permissions: erp.permissions })

// Anything of UGX 1,000,000 or more needs one approver.
await erp.approvals.createRule(maker, {
  entityType: 'purchase',
  threshold: Money.of(1_000_000n, 'UGX'),
  approverCount: 1,
  roles: [],
})

const request = await erp.approvals.request(
  maker,
  'purchase',
  'purchase-77',
  Money.of(2_500_000n, 'UGX'),
)
const decided = await erp.approvals.decide(checker, request.id, 'approve', 'Looks right')
```

## What it does

- **Rules**: for an entity type, an optional amount threshold, how many approvers are needed, and which permissions make someone eligible.
- **Requests**: `request` opens an approval for a record. `isRequired` tells you whether a rule covers an amount.
- **Decisions**: `decide` approves or rejects with a note. The requester cannot decide, and the same person cannot approve twice.
- **Cancel**: a request can be cancelled with a reason.
- **Lookup**: `get`, `list` and `findForEntity`.

## Works with

`documents` uses it: a document that a rule covers goes to `pending_approval` and posts only after the required approvals. Any other module can open requests through its internal API.

## Links

- [Quickstart: require approval](https://core.pimabill.com/start/quickstart/)
- [API reference](https://core.pimabill.com/reference/api/approvals/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/approvals)
- Licence: Apache-2.0
