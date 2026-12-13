import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { assertBalanced, balanceByCurrency } from '../src/balances'
import type { JournalLineInput } from '../src/types'

const usd = (amount: bigint): Money => Money.of(amount, 'USD')

describe('balanced journals', () => {
  it('accepts equal debits and credits', () => {
    const lines: JournalLineInput[] = [
      { accountId: 'cash', amount: usd(100_00n) },
      { accountId: 'revenue', amount: usd(-100_00n) },
    ]
    expect(() => assertBalanced(lines)).not.toThrow()
    expect(balanceByCurrency(lines).get('USD')).toBe(0n)
  })

  it('rejects fewer than two lines', () => {
    expect(() => assertBalanced([{ accountId: 'cash', amount: usd(1n) }])).toThrowError(
      expect.objectContaining({ code: 'JOURNAL_UNBALANCED' }),
    )
  })

  it('rejects an imbalance and reports the amount', () => {
    expect(() =>
      assertBalanced([
        { accountId: 'cash', amount: usd(100n) },
        { accountId: 'revenue', amount: usd(-99n) },
      ]),
    ).toThrowError(
      expect.objectContaining({
        code: 'JOURNAL_UNBALANCED',
        details: { currency: 'USD', imbalance: '1' },
      }),
    )
  })

  it('rejects a zero line', () => {
    expect(() =>
      assertBalanced([
        { accountId: 'cash', amount: usd(0n) },
        { accountId: 'revenue', amount: usd(0n) },
      ]),
    ).toThrowError(expect.objectContaining({ code: 'JOURNAL_UNBALANCED' }))
  })

  it('rejects mixed currencies in one journal', () => {
    expect(() =>
      assertBalanced([
        { accountId: 'cash', amount: Money.of(100n, 'USD') },
        { accountId: 'revenue', amount: Money.of(-100n, 'EUR') },
      ]),
    ).toThrowError(expect.objectContaining({ code: 'JOURNAL_UNBALANCED' }))
  })
})
