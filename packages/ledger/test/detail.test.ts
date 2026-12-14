import { audit } from '@pimacore/audit'
import { Money } from '@pimacore/core'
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

const ugx = (amount: bigint) => Money.of(amount, 'UGX')

/**
 * The journal list and an account's activity: what an accountant opens to
 * see what hit an account and why, with a running balance that agrees with
 * the account's balance on every date.
 */
async function detailFlow(db: TestDatabase) {
  const erp = await bootErp({ db, modules: [audit(), ledger()] })
  try {
    const ctx = ledgerCtx('t_detail')
    const account = (code: string, name: string, type: 'asset' | 'equity' | 'income' | 'expense') =>
      erp.ledger.createAccount(ctx, {
        code,
        name,
        type,
        normalBalance: type === 'asset' || type === 'expense' ? 'debit' : 'credit',
        currency: 'UGX',
      })
    const bank = await account('1010', 'Bank', 'asset')
    const capital = await account('3000', 'Share capital', 'equity')
    const sales = await account('4000', 'Sales', 'income')
    const rent = await account('6100', 'Rent', 'expense')
    const january = await erp.ledger.createPeriod(ctx, {
      startsOn: '2026-01-01',
      endsOn: '2026-01-31',
    })
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-02-01', endsOn: '2026-02-28' })

    const post = (
      key: string,
      on: string,
      debit: string,
      credit: string,
      amount: bigint,
      series?: string,
    ) =>
      erp.ledger.post(ctx, {
        occurredOn: on,
        currency: 'UGX',
        idempotencyKey: key,
        ...(series === undefined ? {} : { series }),
        memo: `Journal ${key}`,
        lines: [
          { accountId: debit, amount: ugx(amount), memo: key },
          { accountId: credit, amount: ugx(-amount) },
        ],
      })
    await post('capital', '2026-01-05', bank.id, capital.id, 1_000_000n)
    await post('sale-1', '2026-01-10', bank.id, sales.id, 500_000n, 'SAL')
    const rentPaid = await post('rent-jan', '2026-01-20', rent.id, bank.id, 300_000n)
    await post('sale-2', '2026-02-03', bank.id, sales.id, 200_000n, 'SAL')
    const reversal = await erp.ledger.reverse(ctx, rentPaid.journal.id, {
      idempotencyKey: 'rent-jan-reversed',
      occurredOn: '2026-02-05',
    })

    // A reversed journal names the journal that reversed it.
    expect((await erp.ledger.getJournal(ctx, rentPaid.journal.id)).reversedBy).toBe(
      reversal.journal.id,
    )
    expect((await erp.ledger.getJournal(ctx, reversal.journal.id)).reversedBy).toBeNull()

    // The journal keeps the memo it was posted with; a reversal says what it reverses.
    expect((await erp.ledger.getJournal(ctx, rentPaid.journal.id)).memo).toBe('Journal rent-jan')
    expect(reversal.journal.memo).toBe(`Reversal of ${rentPaid.journal.number}`)

    // Newest first, with filters and paging.
    const all = await erp.ledger.listJournals(ctx)
    expect(all.map((j) => j.occurredOn)).toEqual([
      '2026-02-05',
      '2026-02-03',
      '2026-01-20',
      '2026-01-10',
      '2026-01-05',
    ])
    expect(all.find((j) => j.id === rentPaid.journal.id)?.reversedBy).toBe(reversal.journal.id)
    const rentJournals = await erp.ledger.listJournals(ctx, { accountId: rent.id })
    expect(rentJournals.map((j) => j.id).sort()).toEqual(
      [rentPaid.journal.id, reversal.journal.id].sort(),
    )
    expect(await erp.ledger.listJournals(ctx, { from: '2026-02-01' })).toHaveLength(2)
    expect(await erp.ledger.listJournals(ctx, { to: '2026-01-10' })).toHaveLength(2)
    expect((await erp.ledger.listJournals(ctx, { series: 'SAL' })).map((j) => j.number)).toEqual([
      '000002',
      '000001',
    ])
    expect(await erp.ledger.listJournals(ctx, { status: 'reversed' })).toHaveLength(1)
    const page = await erp.ledger.listJournals(ctx, { limit: 2, offset: 2 })
    expect(page.map((j) => j.occurredOn)).toEqual(['2026-01-20', '2026-01-10'])

    // The bank's activity from mid-January to the end of February.
    const check = async () => {
      const activity = await erp.ledger.accountActivity(ctx, {
        accountId: bank.id,
        from: '2026-01-15',
        to: '2026-02-28',
      })
      expect(activity.currency).toBe('UGX')
      expect(activity.opening.amount).toBe(1_500_000n)
      expect(
        activity.lines.map((l) => [l.occurredOn, l.amount.amount, l.balance.amount, l.series]),
      ).toEqual([
        ['2026-01-20', -300_000n, 1_200_000n, 'GL'],
        ['2026-02-03', 200_000n, 1_400_000n, 'SAL'],
        ['2026-02-05', 300_000n, 1_700_000n, 'GL'],
      ])
      expect(activity.lines[0]?.journalId).toBe(rentPaid.journal.id)
      // A line without its own memo shows the journal's.
      expect(activity.lines.map((l) => l.memo)).toEqual([
        'Journal rent-jan',
        'sale-2',
        `Reversal of ${rentPaid.journal.number}`,
      ])
      expect(activity.debits.amount).toBe(500_000n)
      expect(activity.credits.amount).toBe(300_000n)
      expect(activity.closing.amount).toBe(1_700_000n)
      const balance = await erp.ledger.balanceAsOf(ctx, bank.id, '2026-02-28')
      expect(activity.closing.amount.toString()).toBe(balance.amount)
    }
    await check()
    // Once January is closed its balances come from a snapshot; the answer is the same.
    await erp.ledger.closePeriod(ctx, january.id)
    await check()

    const sameDay = await erp.ledger.accountActivity(ctx, {
      accountId: sales.id,
      from: '2026-02-03',
      to: '2026-02-03',
    })
    expect(sameDay.opening.amount).toBe(-500_000n)
    expect(sameDay.closing.amount).toBe(-700_000n)

    await expect(
      erp.ledger.accountActivity(ctx, { accountId: bank.id, from: '2026-03-01', to: '2026-02-01' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      erp.ledger.accountActivity(ctx, {
        accountId: 'missing',
        from: '2026-01-01',
        to: '2026-01-31',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(erp.ledger.listJournals(ctx, { limit: 501 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(erp.ledger.listJournals(ledgerCtx('t_detail', []), {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
  } finally {
    await db.close()
  }
}

describe('journal list and account activity', () => {
  it('on SQLite', () => detailFlow(openSqlite()))
  it.skipIf(engineUrls.postgres === undefined)('on PostgreSQL', async () =>
    detailFlow(await openPostgres(engineUrls.postgres ?? '')),
  )
  it.skipIf(engineUrls.mysql === undefined)('on MySQL', async () =>
    detailFlow(await openMysql(engineUrls.mysql ?? '')),
  )
})
