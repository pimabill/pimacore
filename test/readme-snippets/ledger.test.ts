// snippet:start
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, ledger, Money, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const cash = await erp.ledger.createAccount(me, {
  code: '1000',
  name: 'Cash',
  type: 'asset',
  normalBalance: 'debit',
  currency: 'UGX',
})
const sales = await erp.ledger.createAccount(me, {
  code: '4000',
  name: 'Sales',
  type: 'income',
  normalBalance: 'credit',
  currency: 'UGX',
})
await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })

// A debit is positive, a credit negative. The journal must balance.
const posted = await erp.ledger.post(me, {
  occurredOn: '2026-06-15',
  currency: 'UGX',
  idempotencyKey: 'sale-2001',
  lines: [
    { accountId: cash.id, amount: Money.of(50_000n, 'UGX') },
    { accountId: sales.id, amount: Money.of(-50_000n, 'UGX') },
  ],
})

const trial = await erp.ledger.trialBalance(me, '2026-12-31')
// snippet:end

it('posts a balanced journal', () => {
  expect(posted).toBeDefined()
  expect(trial).toHaveLength(2)
})
