# @pimacore/testing

Test helpers for PimaCore: a JSON vector format and runner for ledger behaviour, and the conformance suite that decides whether an engine, adapter or pack is supported.

## Install

```bash
pnpm add -D @pimacore/testing
```

Use it in the tests of an adapter for a new database client, a pack that posts journals, or an app that wants to check its chart of accounts. The example also uses `createErp` and `ledger` from `pimacore`.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { parseVector, runVector } from '@pimacore/testing'
import { createErp, ctx, ledger, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

// A vector is plain JSON: amounts are minor units, and every step has a key.
const vector = parseVector(
  JSON.stringify({
    name: 'sale-and-replay',
    currency: 'UGX',
    steps: [
      {
        op: 'post',
        key: 'sale-1',
        lines: [
          { account: '1100', debit: 100000 },
          { account: '4000', credit: 100000 },
        ],
      },
      {
        op: 'post',
        key: 'sale-1',
        lines: [
          { account: '1100', debit: 100000 },
          { account: '4000', credit: 100000 },
        ],
        expect: 'replayed',
      },
    ],
    expect: { balances: { '1100': 100000, '4000': -100000 }, journals: 1 },
  }),
)

// Run it against a fresh database and your chart of accounts.
const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger()],
})
await erp.migrate()
const me = ctx({ actor: { id: 'u_test', type: 'user' }, permissions: erp.permissions })

const result = await runVector(erp.ledger, me, vector)
```

## What it does

- **Vectors**: a vector is plain JSON with a currency, a list of steps and the expected balances and journal count. Steps post, reverse, close and reopen periods. Amounts are integers in minor units, and every step has an idempotency key, so a replay is something you can assert.
- **`parseVector`**: validates a vector and explains what is wrong, with a fix.
- **`runVector`**: runs a vector against a booted ledger service. It creates the accounts a vector names, from the first digit of the code, and the periods it needs, then checks the expectations.
- **`readVectors`**: reads every vector in a directory. The repository's own vectors run unchanged on PostgreSQL, MySQL and SQLite, with and without database constraints.
- **Conformance**: an engine or adapter is supported when the suite passes against the real database in both the `full` and `guardless` profiles.

## Works with

Runs against `@pimacore/ledger`, usually on a database from your own test setup.

## Links

- [Conformance](https://core.pimabill.com/reference/conformance/)
- [API reference](https://core.pimabill.com/reference/api/testing/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/testing)
- Licence: Apache-2.0
