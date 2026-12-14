import { audit } from '@pimacore/audit'
import {
  assertPermission,
  type Ctx,
  defineModule,
  type ModuleRuntime,
  Money,
  useDeps,
} from '@pimacore/core'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { ledger, ledgerApi, type PostJournalInput, postJournal } from '../src/index'
import { boot, ledgerCtx } from './boot'

const usd = (amount: bigint): Money => Money.of(amount, 'USD')

async function books(tenantId: string) {
  const booted = await boot()
  const ctx = ledgerCtx(tenantId)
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
  const period = await booted.erp.ledger.createPeriod(ctx, {
    startsOn: '2026-01-01',
    endsOn: '2026-01-31',
  })
  return { booted, ctx, cash, revenue, period }
}

describe('ledger commands', () => {
  it('lists every ledger operation in describe() with its permission and JSON Schema', async () => {
    const { booted } = await books('t_describe')
    const operations = booted.erp.describe().operations.filter((op) => op.module === 'ledger')
    expect(operations.map((op) => op.name)).toEqual([
      'ledger.account.activity',
      'ledger.account.create',
      'ledger.account.get',
      'ledger.account.list',
      'ledger.balance.get',
      'ledger.journal.get',
      'ledger.journal.lines',
      'ledger.journal.list',
      'ledger.journal.post',
      'ledger.journal.reverse',
      'ledger.period.close',
      'ledger.period.create',
      'ledger.period.list',
      'ledger.period.lock_for',
      'ledger.period.reopen',
      'ledger.report.balance_sheet',
      'ledger.report.profit_and_loss',
      'ledger.snapshots.rebuild',
      'ledger.trial_balance.get',
      'ledger.verify',
    ])
    expect(operations.filter((op) => op.internal === true).map((op) => op.name)).toEqual([
      'ledger.period.lock_for',
    ])
    const post = operations.find((op) => op.name === postJournal.name)
    expect(post?.kind).toBe('command')
    expect(post?.permission).toBe('ledger.post')
    expect(post?.input).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['occurredOn', 'currency', 'idempotencyKey']),
      additionalProperties: false,
    })
  })

  it('accepts amounts in their JSON form, as an HTTP or agent caller sends them', async () => {
    const { booted, ctx, cash, revenue } = await books('t_wire')
    const posted = await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-10',
      currency: 'USD',
      idempotencyKey: 'wire-1',
      lines: [
        { accountId: cash.id, amount: { amount: '2500', currency: 'USD' } as unknown as Money },
        { accountId: revenue.id, amount: { amount: '-2500', currency: 'USD' } as unknown as Money },
      ],
    })
    expect(posted.journal.status).toBe('posted')
    const lines = await booted.erp.ledger.getJournalLines(ctx, posted.journal.id)
    expect(lines.map((line) => line.amount.amount).sort()).toEqual([-2500n, 2500n])
  })

  it('rejects unknown input fields instead of ignoring them', async () => {
    const { booted, ctx } = await books('t_strict')
    await expect(
      booted.erp.ledger.createPeriod(ctx, {
        startsOn: '2026-02-01',
        endsOn: '2026-02-28',
        ...({ endOn: '2026-02-28' } as object),
      }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT', details: { path: 'endOn' } }),
    )
  })

  it('posts through the internal API without the ledger.post permission, still audited', async () => {
    const db = openSqlite()
    const erp = await bootErp({ db, modules: [audit(), ledger(), sales()] })
    const admin = ledgerCtx('t_internal')
    const cash = await erp.ledger.createAccount(admin, {
      code: '1100',
      name: 'Cash',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'USD',
    })
    const revenue = await erp.ledger.createAccount(admin, {
      code: '4000',
      name: 'Revenue',
      type: 'income',
      normalBalance: 'credit',
      currency: 'USD',
    })
    await erp.ledger.createPeriod(admin, { startsOn: '2026-01-01', endsOn: '2026-01-31' })
    const clerk = ledgerCtx('t_internal', ['sales.record'])
    const input = {
      occurredOn: '2026-01-12',
      currency: 'USD',
      idempotencyKey: 'sale-1',
      lines: [
        { accountId: cash.id, amount: usd(100n) },
        { accountId: revenue.id, amount: usd(-100n) },
      ],
    }

    await expect(erp.ledger.post(clerk, input)).rejects.toThrowError(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    )
    const journal = await erp.sales.record(clerk, input)
    expect(journal.postedBy).toBe('u_tester')
    const timeline = await erp.audit.timeline(admin, 'ledger_journal', journal.id)
    expect(timeline.map((event) => event.action)).toEqual(['ledger.journal.posted'])
  })

  it('verify passes on healthy books and reports a tampered snapshot', async () => {
    const { booted, ctx, cash, revenue, period } = await books('t_verify')
    await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-20',
      currency: 'USD',
      idempotencyKey: 'v-1',
      lines: [
        { accountId: cash.id, amount: usd(700n) },
        { accountId: revenue.id, amount: usd(-700n) },
      ],
    })
    await booted.erp.ledger.closePeriod(ctx, period.id)
    const healthy = await booted.erp.ledger.verify(ctx)
    expect(healthy).toMatchObject({ valid: true, journalsChecked: 1, snapshotsChecked: 2 })

    await booted.rawDb
      .updateTable('ledger_snapshot')
      .set({ balance_minor: 1n })
      .where('account_id', '=', cash.id)
      .execute()
    const tampered = await booted.erp.ledger.verify(ctx)
    expect(tampered.valid).toBe(false)
    expect(tampered.issues).toEqual([
      expect.objectContaining({
        kind: 'snapshot_mismatch',
        details: expect.objectContaining({ accountId: cash.id, snapshot: '1', lines: '700' }),
      }),
    ])

    await booted.erp.ledger.rebuild(ctx)
    expect((await booted.erp.ledger.verify(ctx)).valid).toBe(true)
  })

  it('numbers journals per series from the kernel sequence', async () => {
    const { booted, ctx, cash, revenue } = await books('t_series')
    const post = (key: string, series?: string) =>
      booted.erp.ledger.post(ctx, {
        occurredOn: '2026-01-05',
        currency: 'USD',
        idempotencyKey: key,
        ...(series === undefined ? {} : { series }),
        lines: [
          { accountId: cash.id, amount: usd(1n) },
          { accountId: revenue.id, amount: usd(-1n) },
        ],
      })
    expect((await post('a')).journal.number).toBe('000001')
    expect((await post('b', 'ADJ')).journal.number).toBe('000001')
    expect((await post('c')).journal.number).toBe('000002')
  })
})

/** A minimal pack that posts through the ledger's internal API, as documents does. */
function sales() {
  const deps = { ledger: ledgerApi }
  return defineModule({
    id: 'sales',
    version: '0.0.0',
    deps,
    permissions: ['sales.record'],
    services: {
      sales: (runtime: ModuleRuntime) => ({
        async record(context: Ctx, input: PostJournalInput) {
          assertPermission(context, 'sales.record')
          const { ledger: api } = useDeps(runtime, deps)
          return (await api.post(context, input)).journal
        },
      }),
    },
  })
}
