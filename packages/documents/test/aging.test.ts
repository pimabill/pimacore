import { approvals } from '@pimacore/approvals'
import { audit } from '@pimacore/audit'
import { catalog } from '@pimacore/catalog'
import { FixedClock, Money } from '@pimacore/core'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import {
  bootErp,
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { agingBuckets, daysBetween } from '../src/domain'
import { documents } from '../src/index'
import { documentsCtx, settlement } from './boot'

const ctx = documentsCtx('u_bursar', undefined, 't_aging')
const ugx = (amount: bigint) => Money.of(amount, 'UGX')

async function exercise(db: TestDatabase): Promise<void> {
  try {
    const erp = await bootErp({
      db,
      modules: [audit(), parties(), catalog(), approvals(), ledger(), documents(), settlement()],
      clock: new FixedClock('2026-04-30T09:00:00.000Z'),
    })
    const account = (code: string, type: 'asset' | 'liability' | 'income' | 'expense') =>
      erp.ledger.createAccount(ctx, {
        code,
        name: code,
        type,
        normalBalance: type === 'asset' || type === 'expense' ? 'debit' : 'credit',
        currency: 'UGX',
      })
    const receivable = await account('1200', 'asset')
    const payable = await account('2100', 'liability')
    const revenue = await account('4000', 'income')
    const expense = await account('5000', 'expense')
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    await erp.documents.createPostingRule(ctx, {
      documentType: 'invoice',
      legs: [
        { role: 'receivable', accountId: receivable.id, direction: 'debit' },
        { role: 'revenue', accountId: revenue.id, direction: 'credit' },
      ],
    })
    await erp.documents.createPostingRule(ctx, {
      documentType: 'bill',
      legs: [
        { role: 'expense', accountId: expense.id, direction: 'debit' },
        { role: 'payable', accountId: payable.id, direction: 'credit' },
      ],
    })

    const amina = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'Amina',
      roles: ['customer'],
    })
    const brian = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'brian',
      roles: ['customer'],
    })
    const supplier = await erp.parties.create(ctx, {
      kind: 'organisation',
      displayName: 'Stationers Ltd',
      roles: ['supplier'],
    })

    let key = 0
    const invoice = (
      partyId: string,
      occurredOn: string,
      dueOn: string | undefined,
      amount: bigint,
    ) => {
      key += 1
      return erp.documents.issue(ctx, 'invoice', {
        partyId,
        currency: 'UGX',
        occurredOn,
        ...(dueOn === undefined ? {} : { dueOn }),
        idempotencyKey: `inv-${key}`,
        lines: [{ description: 'Fees', quantity: '1', unitPrice: ugx(amount) }],
      })
    }

    // As of 2026-04-30:
    await invoice(amina.id, '2026-04-01', '2026-05-15', 1_000_000n) // not yet due: current
    await invoice(amina.id, '2026-03-01', '2026-03-31', 500_000n) // 30 days overdue: 1-30
    const partly = await invoice(brian.id, '2026-02-01', '2026-02-28', 800_000n) // 61 days: 61-90
    await invoice(brian.id, '2026-01-02', undefined, 300_000n) // due on date, 118 days: over 90
    const paid = await invoice(brian.id, '2026-04-10', undefined, 200_000n)
    await invoice(amina.id, '2026-05-02', undefined, 999n) // after asOf: left out
    await erp.settlement.applyAllocation(ctx, partly.id, ugx(300_000n))
    await erp.settlement.applyAllocation(ctx, paid.id, ugx(200_000n))
    await erp.documents.issue(ctx, 'bill', {
      partyId: supplier.id,
      currency: 'UGX',
      occurredOn: '2026-04-20',
      dueOn: '2026-04-25',
      idempotencyKey: 'bill-1',
      lines: [{ description: 'Paper', quantity: '10', unitPrice: ugx(15_000n) }],
    })

    expect((await erp.documents.get(ctx, partly.id)).dueOn).toBe('2026-02-28')

    const report = await erp.documents.aging(ctx, { kind: 'receivable', asOf: '2026-04-30' })
    expect(report.buckets.map((bucket) => bucket.label)).toEqual([
      'current',
      '1-30',
      '31-60',
      '61-90',
      'over 90',
    ])
    expect(report.rows).toEqual([
      {
        partyId: amina.id,
        partyName: 'Amina',
        currency: 'UGX',
        amounts: ['1000000', '500000', '0', '0', '0'],
        total: '1500000',
        documents: 2,
      },
      {
        partyId: brian.id,
        partyName: 'brian',
        currency: 'UGX',
        amounts: ['0', '0', '0', '500000', '300000'],
        total: '800000',
        documents: 2,
      },
    ])
    expect(report.totals).toEqual([
      {
        currency: 'UGX',
        amounts: ['1000000', '500000', '0', '500000', '300000'],
        total: '2300000',
      },
    ])

    // Payables age bills; asOf defaults to today (the clock), custom buckets apply.
    const payables = await erp.documents.aging(ctx, { kind: 'payable', buckets: [7] })
    expect(payables.asOf).toBe('2026-04-30')
    expect(payables.buckets.map((bucket) => bucket.label)).toEqual(['current', '1-7', 'over 7'])
    expect(payables.rows).toMatchObject([
      { partyName: 'Stationers Ltd', amounts: ['0', '150000', '0'], total: '150000' },
    ])

    expect(await erp.documents.aging(ctx, { kind: 'receivable', currency: 'KES' })).toMatchObject({
      rows: [],
      totals: [],
    })
  } finally {
    await db.close()
  }
}

describe('aging report', () => {
  it('buckets open invoices and bills by days overdue on SQLite', async () => {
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

  it('builds buckets from ascending limits and refuses others', () => {
    expect(agingBuckets([30])).toEqual([
      { label: 'current', minDaysOverdue: null, maxDaysOverdue: 0 },
      { label: '1-30', minDaysOverdue: 1, maxDaysOverdue: 30 },
      { label: 'over 30', minDaysOverdue: 31, maxDaysOverdue: null },
    ])
    expect(() => agingBuckets([60, 30])).toThrow()
    expect(() => agingBuckets([0])).toThrow()
    expect(daysBetween('2026-02-28', '2026-03-01')).toBe(1)
    expect(daysBetween('2026-03-29', '2026-03-30')).toBe(1)
    expect(daysBetween('2026-05-15', '2026-04-30')).toBe(-15)
  })

  it('refuses a due date before the document date', async () => {
    const db = openSqlite()
    const erp = await bootErp({
      db,
      modules: [audit(), parties(), catalog(), approvals(), ledger(), documents(), settlement()],
    })
    const party = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'X',
      roles: ['customer'],
    })
    await expect(
      erp.documents.createDraft(ctx, 'invoice', {
        partyId: party.id,
        currency: 'UGX',
        occurredOn: '2026-03-10',
        dueOn: '2026-03-01',
        idempotencyKey: 'early',
        lines: [{ description: 'Fees', quantity: '1', unitPrice: ugx(1n) }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})
