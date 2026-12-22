# @pimacore/settings

Typed settings for each tenant, and gapless number series.

## Install

```bash
pnpm add @pimacore/settings
```

Apps normally install `pimacore`, which re-exports `settings()`. Install `@pimacore/settings` on its own for a library or pack that reads settings through its internal API.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, nodeSqliteExecutor, settings } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [settings()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

await erp.settings.set(me, 'invoice.footer', 'Thank you for your business')
const footer = await erp.settings.get(me, 'invoice.footer')

// Gapless numbers for any series you name.
const first = await erp.settings.nextNumber(me, 'receipt')
const second = await erp.settings.nextNumber(me, 'receipt')
```

## What it does

- **Values**: `set`, `get` and `list` store any JSON value under a key, per tenant. Setting the same value again changes nothing and writes no audit entry.
- **Series**: `nextNumber` returns the next number of a named series, zero-padded to six digits, with no gaps.
- **Guards**: a module that owns a key can refuse a value it cannot accept. `inventory.costing` takes only `moving_average` or `fifo`, and is refused once stock has moved.
- **Audited**: every change is recorded in the audit trail.

## Works with

`payments`, `inventory` and `manufacturing` read their account ids and options from settings, for example `payments.bank_account_id` and `inventory.default_location_id`. They also accept the accounts as module options.

## Links

- [Inventory guide: set up](https://core.pimabill.com/guides/inventory/#set-up)
- [API reference](https://core.pimabill.com/reference/api/settings/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/settings)
- Licence: Apache-2.0
