import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { boot, ledgerCtx } from './boot'

const usd = (amount: bigint): Money => Money.of(amount, 'USD')

/**
 * Snapshots are written at a closed period's end date and balance reads skip
 * lines on or before it. That is only sound if closed periods form a prefix
 * of the calendar: otherwise a later posting into an earlier open period is
 * silently excluded from every balance (while the trial balance still balances).
 */
describe('ledger period ordering', () => {
  async function setup() {
    const booted = await boot()
    const ctx = ledgerCtx('t_order')
    const cash = await booted.erp.ledger.createAccount(ctx, {
      code: '1100',
      name: 'Cash',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'USD',
    })
    const revenue = await booted.erp.ledger.createAccount(ctx, {
      code: '4000',
      name: 'Revenue',
      type: 'income',
      normalBalance: 'credit',
      currency: 'USD',
    })
    const jan = await booted.erp.ledger.createPeriod(ctx, {
      startsOn: '2026-01-01',
      endsOn: '2026-01-31',
    })
    const feb = await booted.erp.ledger.createPeriod(ctx, {
      startsOn: '2026-02-01',
      endsOn: '2026-02-28',
    })
    const sale = (key: string, occurredOn: string, amount: bigint) =>
      booted.erp.ledger.post(ctx, {
        occurredOn,
        currency: 'USD',
        idempotencyKey: key,
        lines: [
          { accountId: cash.id, amount: usd(amount) },
          { accountId: revenue.id, amount: usd(-amount) },
        ],
      })
    return { booted, ctx, cash, jan, feb, sale }
  }

  it('refuses to close a period while an earlier one is open', async () => {
    const s = await setup()
    await s.sale('feb', '2026-02-10', 100n)
    await expect(s.booted.erp.ledger.closePeriod(s.ctx, s.feb.id)).rejects.toThrowError(
      expect.objectContaining({ code: 'CONFLICT' }),
    )
    // Posting into January still counts toward every later balance.
    await s.sale('jan', '2026-01-15', 50n)
    expect((await s.booted.erp.ledger.balanceAsOf(s.ctx, s.cash.id, '2026-03-01')).amount).toBe(
      '150',
    )
  })

  it('refuses to reopen a period while a later one is closed', async () => {
    const s = await setup()
    await s.booted.erp.ledger.closePeriod(s.ctx, s.jan.id)
    await s.booted.erp.ledger.closePeriod(s.ctx, s.feb.id)
    await expect(s.booted.erp.ledger.reopenPeriod(s.ctx, s.jan.id)).rejects.toThrowError(
      expect.objectContaining({ code: 'CONFLICT' }),
    )
    await s.booted.erp.ledger.reopenPeriod(s.ctx, s.feb.id)
    await s.booted.erp.ledger.reopenPeriod(s.ctx, s.jan.id)
    await s.sale('jan', '2026-01-15', 50n)
    expect((await s.booted.erp.ledger.balanceAsOf(s.ctx, s.cash.id, '2026-03-01')).amount).toBe(
      '50',
    )
  })
})
