# @pimacore/parties

Customers, suppliers and other people and organisations, kept as one record each with roles, addresses and contacts.

## Install

```bash
pnpm add @pimacore/parties
```

Apps normally install `pimacore`, which re-exports `parties()`. Install `@pimacore/parties` on its own for a library or pack that needs its types.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, nodeSqliteExecutor, parties } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [parties()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const acme = await erp.parties.create(me, {
  kind: 'organisation',
  displayName: 'Acme Ltd',
  taxId: '1000000000',
  roles: ['customer'],
})
await erp.parties.addRole(me, acme.id, 'supplier')
await erp.parties.addContact(me, acme.id, { kind: 'email', value: 'accounts@example.com' })

const customers = await erp.parties.list(me, { role: 'customer' })
```

## What it does

- **Parties**: a `person` or an `organisation`, with a display name, an optional legal name and tax id.
- **Roles**: `customer`, `supplier`, `employee` or `other`. One party can hold several, so a customer that is also a supplier is one record.
- **Addresses and contacts**: add as many as you need to a party.
- **Lookup**: `get`, `list` (optionally by role) and `names`, which resolves many ids to names in one call.
- **Audited**: every create and change is recorded in the audit trail.

## Works with

`documents` and `payments` refer to parties by id, so install `parties` with them.

## Links

- [Quickstart](https://core.pimabill.com/start/quickstart/)
- [API reference](https://core.pimabill.com/reference/api/parties/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/parties)
- Licence: Apache-2.0
