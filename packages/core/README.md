# @pimacore/core

The kernel of PimaCore: exact money, ids, the clock, errors, permissions, tenancy, and the module and command contract every other package builds on.

## Install

```bash
pnpm add @pimacore/core
```

Apps normally install `pimacore`, which re-exports everything here and supplies the database ports `createErp` needs. Install `@pimacore/core` on its own for a library or pack that only defines modules and commands.

## Quick start

A module with one command, run through the kernel. The example uses `createErp` from `pimacore`, because core's own `createErp` needs the storage package's outbox writer.

```ts
import { DatabaseSync } from 'node:sqlite'
import { ctx, defineCommand, defineModule, isErpError, Money, s } from '@pimacore/core'
import { createErp, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

// One command: validated input, a declared permission, an audit entry.
const recordTip = defineCommand({
  name: 'tips.tip.record',
  permission: 'tips.write',
  description: 'Record a tip.',
  input: s.object({ amount: s.money({ positive: true }) }),
  async handler(cx, input) {
    const id = `tip-${input.amount.amount}`
    cx.audit({
      action: 'tips.tip_recorded',
      entityType: 'tip',
      entityId: id,
      changes: { amount: { from: null, to: input.amount.amount.toString() } },
    })
    return { id, amount: input.amount }
  },
})

const tips = defineModule({
  id: 'tips',
  version: '0.1.0',
  dependsOn: ['audit'],
  services: {},
  commands: [recordTip],
  permissions: ['tips.write'],
})

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [tips],
})
await erp.migrate()

const waiter = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: ['tips.write'] })
const tip = await erp.execute('tips.tip.record', waiter, { amount: Money.of(5_000n, 'UGX') })

// Without the permission the command refuses, with a code and a fix.
const guest = ctx({ actor: { id: 'u_2', type: 'user' }, permissions: [] })
const refused = await erp
  .execute('tips.tip.record', guest, { amount: Money.of(5_000n, 'UGX') })
  .catch((error: unknown) => error)
```

## What it does

- **`Money`**: an amount in minor units as a `bigint`, with its currency. `Money.of(5_000n, 'UGX')`, `Money.fromDecimal('100.50', 'USD')`, `Money.zero('UGX')`. No floating point anywhere. A `CurrencyRegistry` adds currencies beyond ISO 4217.
- **Commands and queries**: `defineCommand` and `defineQuery` give an operation a name, a declared permission, an input schema and a handler. The kernel checks the permission, validates the input, runs the handler in a savepoint, then writes the audit entry and the events. A command that neither audits nor calls `cx.unchanged(reason)` fails.
- **`s`**: the schema builder for inputs (`s.object`, `s.string`, `s.money`, `s.integer`, `s.json` and more). Schemas validate strictly and export as JSON Schema.
- **Modules**: `defineModule` declares a module's tables, migrations, commands, services, events and permissions. `createErp` installs them in dependency order.
- **`Ctx`**: the tenant, the actor and the permissions of one call. `ctx()` builds one.
- **`ErpError`**: every failure has a stable `code`, a message, a `fix` and a `retryable` flag. `isErpError` narrows an unknown value.
- **Ids, clocks and tenancy**: `newId`, `systemClock` and `FixedClock` for tests, and `singleTenant` and `inSchema` to place tenants in shared tables or one schema each.
- **Transactions**: `retryTransaction` repeats a whole host transaction after a retryable error. `withSavepoint` is what each command runs inside.

## Works with

Every other `@pimacore/*` package depends on core. `@pimacore/storage` supplies the executors, migrations, outbox and sequences that `createErp` needs, and the `pimacore` umbrella wires them for you.

## Links

- [Commands and audit](https://core.pimabill.com/concepts/commands/), [your transaction](https://core.pimabill.com/concepts/transactions/), [money](https://core.pimabill.com/concepts/money/) and [errors](https://core.pimabill.com/concepts/errors/)
- [Writing a pack](https://core.pimabill.com/guides/writing-a-pack/)
- [API reference](https://core.pimabill.com/reference/api/core/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/core)
- Licence: Apache-2.0
