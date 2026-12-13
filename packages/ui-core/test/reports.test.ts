import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { agingTable, balanceSheetRows, profitAndLossRows } from '../src/index'

const line = (accountId: string, code: string, amount: string, parentId: string | null = null) => ({
  accountId,
  code,
  name: `Account ${code}`,
  parentId,
  amount,
})

describe('statement rows', () => {
  it('lays out a profit and loss with sub-accounts under their parent', () => {
    const rows = profitAndLossRows(
      {
        currency: 'USD',
        income: {
          lines: [
            line('b', '4100', '2500', 'a'),
            line('a', '4000', '10000'),
            line('c', '4050', '-500'),
          ],
          total: '12000',
        },
        expenses: { lines: [line('e', '5000', '4000')], total: '4000' },
        netIncome: '8000',
      },
      { labels: { netIncome: 'Profit' } },
    )
    expect(
      rows.map((row) => [row.kind, row.code ?? row.label, row.depth, row.amount?.amount ?? null]),
    ).toEqual([
      ['section', 'Income', 0, null],
      ['account', '4000', 1, 10000n],
      ['account', '4100', 2, 2500n],
      ['account', '4050', 1, -500n],
      ['total', 'Total income', 0, 12000n],
      ['section', 'Expenses', 0, null],
      ['account', '5000', 1, 4000n],
      ['total', 'Total expenses', 0, 4000n],
      ['grand-total', 'Profit', 0, 8000n],
    ])
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length)
  })

  it('puts current earnings inside equity so the totals agree', () => {
    const rows = balanceSheetRows({
      currency: 'UGX',
      assets: { lines: [line('cash', '1000', '118000')], total: '118000' },
      liabilities: { lines: [line('vat', '2200', '18000')], total: '18000' },
      equity: { lines: [], total: '0' },
      currentEarnings: '100000',
      totalLiabilitiesAndEquity: '118000',
    })
    const byKey = new Map(rows.map((row) => [row.key, row]))
    expect(byKey.get('assets:total')?.amount?.equals(Money.of(118000n, 'UGX'))).toBe(true)
    expect(byKey.get('equity:current-earnings')?.amount?.amount).toBe(100000n)
    expect(byKey.get('equity:total')?.amount?.amount).toBe(100000n)
    expect(rows.at(-1)).toMatchObject({
      kind: 'grand-total',
      label: 'Total liabilities and equity',
    })
    expect(rows.map((row) => row.key).indexOf('equity:current-earnings')).toBe(
      rows.map((row) => row.key).indexOf('equity:total') - 1,
    )
  })

  it('turns an aging report into a table of Money', () => {
    const table = agingTable({
      buckets: [{ label: 'current' }, { label: '1-30' }],
      rows: [
        {
          partyId: 'p1',
          partyName: 'Acme',
          currency: 'USD',
          amounts: ['100', '250'],
          total: '350',
          documents: 2,
        },
      ],
      totals: [{ currency: 'USD', amounts: ['100', '250'], total: '350' }],
    })
    expect(table.columns).toEqual([
      { key: 'bucket-0', label: 'current' },
      { key: 'bucket-1', label: '1-30' },
    ])
    expect(table.rows[0]?.cells.map((cell) => cell.amount)).toEqual([100n, 250n])
    expect(table.totals[0]?.total.toDecimalString()).toBe('3.50')
  })
})
