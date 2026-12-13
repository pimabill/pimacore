import { audit } from '@pimacore/audit'
import { ErpError, Money } from '@pimacore/core'
import {
  bootErp,
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { ledger } from '../src/index'
import { ledgerCtx } from './boot'

const ctx = ledgerCtx('t_reports')
const ugx = (amount: bigint) => Money.of(amount, 'UGX')

/**
 * A small school's books over January and February, with a contra-income
 * account, a reversed journal, a closed period (snapshots) and a second
 * currency, so each report's arithmetic is checked against known figures.
 */
async function exercise(db: TestDatabase): Promise<void> {
  try {
    const erp = await bootErp({ db, modules: [audit(), ledger()] })
    const account = async (
      code: string,
      name: string,
      type: 'asset' | 'liability' | 'equity' | 'income' | 'expense',
      currency = 'UGX',
    ) =>
      erp.ledger.createAccount(ctx, {
        code,
        name,
        type,
        normalBalance: type === 'asset' || type === 'expense' ? 'debit' : 'credit',
        currency,
      })
    const bank = await account('1000', 'Bank', 'asset')
    const receivable = await account('1200', 'Fees receivable', 'asset')
    const deposits = await account('2000', 'Student deposits', 'liability')
    const capital = await account('3000', 'Capital', 'equity')
    const tuition = await account('4000', 'Tuition', 'income')
    const refunds = await account('4900', 'Refunds', 'income')
    const salaries = await account('5000', 'Salaries', 'expense')
    const usdBank = await account('1010', 'Bank (USD)', 'asset', 'USD')
    const usdCapital = await account('3010', 'Capital (USD)', 'equity', 'USD')

    const january = await erp.ledger.createPeriod(ctx, {
      startsOn: '2026-01-01',
      endsOn: '2026-01-31',
    })
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-02-01', endsOn: '2026-02-28' })

    let key = 0
    const post = (occurredOn: string, debit: string, credit: string, amount: Money) => {
      key += 1
      return erp.ledger.post(ctx, {
        occurredOn,
        currency: amount.currency,
        idempotencyKey: `j${key}`,
        lines: [
          { accountId: debit, amount },
          { accountId: credit, amount: amount.negate() },
        ],
      })
    }

    await post('2026-01-05', bank.id, capital.id, ugx(10_000_000n))
    await post('2026-01-10', receivable.id, tuition.id, ugx(3_000_000n))
    await post('2026-01-20', salaries.id, bank.id, ugx(1_200_000n))
    await post('2026-01-25', refunds.id, bank.id, ugx(200_000n))
    await post('2026-01-28', bank.id, deposits.id, ugx(400_000n))
    await post('2026-01-30', usdBank.id, usdCapital.id, Money.of(50_000n, 'USD'))
    await erp.ledger.closePeriod(ctx, january.id)

    await post('2026-02-03', receivable.id, tuition.id, ugx(2_000_000n))
    const mistake = await post('2026-02-10', salaries.id, bank.id, ugx(999_000n))
    await erp.ledger.reverse(ctx, mistake.journal.id, { idempotencyKey: 'undo' })

    // Profit and loss: the contra account reduces income; the reversal nets out.
    const jan = await erp.ledger.profitAndLoss(ctx, {
      from: '2026-01-01',
      to: '2026-01-31',
      currency: 'UGX',
    })
    expect(jan.income.lines.map((line) => [line.code, line.amount])).toEqual([
      ['4000', '3000000'],
      ['4900', '-200000'],
    ])
    expect(jan.income.total).toBe('2800000')
    expect(jan.expenses).toMatchObject({
      total: '1200000',
      lines: [{ code: '5000', amount: '1200000' }],
    })
    expect(jan.netIncome).toBe('1600000')

    const feb = await erp.ledger.profitAndLoss(ctx, {
      from: '2026-02-01',
      to: '2026-02-28',
      currency: 'UGX',
    })
    expect(feb.income.total).toBe('2000000')
    expect(feb.expenses).toEqual({ type: 'expense', lines: [], total: '0' })
    expect(feb.netIncome).toBe('2000000')

    const both = await erp.ledger.profitAndLoss(ctx, {
      from: '2026-01-01',
      to: '2026-02-28',
      currency: 'UGX',
    })
    expect(both.netIncome).toBe('3600000')

    // Balance sheet at a closed period's end (snapshots) and after it (snapshots + lines).
    const endJan = await erp.ledger.balanceSheet(ctx, { asOf: '2026-01-31', currency: 'UGX' })
    expect(endJan.assets.lines.map((line) => [line.code, line.amount])).toEqual([
      ['1000', '9000000'],
      ['1200', '3000000'],
    ])
    expect(endJan.liabilities.total).toBe('400000')
    expect(endJan.equity.total).toBe('10000000')
    expect(endJan.currentEarnings).toBe('1600000')
    expect(endJan.totalLiabilitiesAndEquity).toBe('12000000')
    expect(endJan.balanced).toBe(true)

    const endFeb = await erp.ledger.balanceSheet(ctx, { asOf: '2026-02-28', currency: 'UGX' })
    expect(endFeb.assets.total).toBe('14000000')
    expect(endFeb.currentEarnings).toBe('3600000')
    expect(endFeb.totalLiabilitiesAndEquity).toBe('14000000')
    expect(endFeb.balanced).toBe(true)

    // Currencies never mix.
    const usd = await erp.ledger.balanceSheet(ctx, { asOf: '2026-02-28', currency: 'USD' })
    expect(usd.assets).toMatchObject({ total: '50000', lines: [{ code: '1010' }] })
    expect(usd.equity.total).toBe('50000')
    expect(usd.balanced).toBe(true)
    const usdPl = await erp.ledger.profitAndLoss(ctx, {
      from: '2026-01-01',
      to: '2026-12-31',
      currency: 'USD',
    })
    expect(usdPl.netIncome).toBe('0')

    // The reports agree with the trial balance they are derived from: the
    // income and expense rows net to current earnings.
    const trial = await erp.ledger.trialBalance(ctx, '2026-02-28')
    const signed = trial
      .filter((row) => row.currency === 'UGX' && (row.type === 'income' || row.type === 'expense'))
      .reduce((sum, row) => sum + BigInt(row.debit) - BigInt(row.credit), 0n)
    expect((-signed).toString()).toBe(endFeb.currentEarnings)
  } finally {
    await db.close()
  }
}

describe('financial reports', () => {
  it('produces profit and loss and balance sheet on SQLite', async () => {
    await exercise(openSqlite())
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'does the same on PostgreSQL',
    async () => {
      if (engineUrls.postgres !== undefined) await exercise(await openPostgres(engineUrls.postgres))
    },
    60_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'does the same on MySQL',
    async () => {
      if (engineUrls.mysql !== undefined) await exercise(await openMysql(engineUrls.mysql))
    },
    60_000,
  )

  it('refuses a range that ends before it starts, and needs ledger.read', async () => {
    const db = openSqlite()
    const erp = await bootErp({ db, modules: [audit(), ledger()] })
    await expect(
      erp.ledger.profitAndLoss(ctx, { from: '2026-02-01', to: '2026-01-31', currency: 'UGX' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      erp.ledger.balanceSheet(ledgerCtx('t_reports', []), { asOf: '2026-01-31', currency: 'UGX' }),
    ).rejects.toBeInstanceOf(ErpError)
  })
})
