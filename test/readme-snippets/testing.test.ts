// snippet:start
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
// snippet:end

it('posts once and replays once', () => {
  expect(result.journals).toBe(1)
  expect(result.balances.get('1100')).toBe(100_000n)
})
