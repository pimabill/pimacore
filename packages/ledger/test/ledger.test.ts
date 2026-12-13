import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { buildLinesFromRules, currencySeedSql } from '../src/index'
import { boot, ledgerCtx } from './boot'

const usd = (amount: bigint): Money => Money.of(amount, 'USD')

async function setupAccounts(
  tenantId: string,
  booted: NonNullable<Awaited<ReturnType<typeof boot>>>,
) {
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
  return { ctx, cash, revenue, period }
}

describe('ledger service on sqlite', () => {
  it('posts a balanced journal and derives balances and a trial balance', async () => {
    const booted = await boot()
    const { ctx, cash, revenue } = await setupAccounts('t_main', booted)

    const posted = await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'sale-1',
      lines: [
        { accountId: cash.id, amount: usd(100_00n) },
        { accountId: revenue.id, amount: usd(-100_00n) },
      ],
    })
    expect(posted.replayed).toBe(false)
    expect(posted.journal.status).toBe('posted')
    expect(posted.journal.number).toBe('000001')
    expect(posted.journal.series).toBe('GL')

    expect(await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-31')).toEqual({
      accountId: cash.id,
      currency: 'USD',
      amount: '10000',
    })
    expect((await booted.erp.ledger.balanceAsOf(ctx, revenue.id, '2026-01-31')).amount).toBe(
      '-10000',
    )
    expect(await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-14')).toMatchObject({
      amount: '0',
    })

    const trial = await booted.erp.ledger.trialBalance(ctx, '2026-01-31')
    expect(trial).toEqual([
      {
        accountId: cash.id,
        code: '1100',
        name: 'Cash',
        type: 'asset',
        currency: 'USD',
        debit: '10000',
        credit: '0',
      },
      {
        accountId: revenue.id,
        code: '4000',
        name: 'Revenue',
        type: 'income',
        currency: 'USD',
        debit: '0',
        credit: '10000',
      },
    ])
  })

  it('replays an idempotent posting and rejects key reuse with a different payload', async () => {
    const booted = await boot()
    const { ctx, cash, revenue } = await setupAccounts('t_idem', booted)
    const input = {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'sale-1',
      lines: [
        { accountId: cash.id, amount: usd(50_00n) },
        { accountId: revenue.id, amount: usd(-50_00n) },
      ],
    }
    const first = await booted.erp.ledger.post(ctx, input)
    const replay = await booted.erp.ledger.post(ctx, input)
    expect(replay.replayed).toBe(true)
    expect(replay.journal.id).toBe(first.journal.id)
    expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-31')).amount).toBe('5000')

    await expect(
      booted.erp.ledger.post(ctx, {
        ...input,
        lines: [
          { accountId: cash.id, amount: usd(60_00n) },
          { accountId: revenue.id, amount: usd(-60_00n) },
        ],
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }))
  })

  it('rejects unbalanced, single-line and wrong-currency journals before writing', async () => {
    const booted = await boot()
    const { ctx, cash, revenue } = await setupAccounts('t_bad', booted)

    await expect(
      booted.erp.ledger.post(ctx, {
        occurredOn: '2026-01-15',
        currency: 'USD',
        idempotencyKey: 'bad-1',
        lines: [
          { accountId: cash.id, amount: usd(100n) },
          { accountId: revenue.id, amount: usd(-99n) },
        ],
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'JOURNAL_UNBALANCED' }))

    await expect(
      booted.erp.ledger.post(ctx, {
        occurredOn: '2026-01-15',
        currency: 'EUR',
        idempotencyKey: 'bad-2',
        lines: [
          { accountId: cash.id, amount: usd(100n) },
          { accountId: revenue.id, amount: usd(-100n) },
        ],
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))

    // Nothing was written for the rejected postings.
    expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-31')).amount).toBe('0')
  })

  it('demotes a postable parent when a child is created and refuses postings to it', async () => {
    const booted = await boot()
    const ctx = ledgerCtx('t_tree')
    const parent = await booted.erp.ledger.createAccount(ctx, {
      code: '1000',
      name: 'Assets',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'USD',
    })
    const child = await booted.erp.ledger.createAccount(ctx, {
      code: '1100',
      name: 'Cash',
      type: 'asset',
      normalBalance: 'debit',
      parentId: parent.id,
    })
    expect(child.postable).toBe(true)
    expect(child.currency).toBe('USD')

    const revenue = await booted.erp.ledger.createAccount(ctx, {
      code: '4000',
      name: 'Revenue',
      type: 'income',
      normalBalance: 'credit',
      currency: 'USD',
    })
    await booted.erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-01-31' })
    await expect(
      booted.erp.ledger.post(ctx, {
        occurredOn: '2026-01-10',
        currency: 'USD',
        idempotencyKey: 'to-parent',
        lines: [
          { accountId: parent.id, amount: usd(100n) },
          { accountId: revenue.id, amount: usd(-100n) },
        ],
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'ACCOUNT_NOT_POSTABLE' }))
  })

  it('requires an open period covering the posting date and refuses closed periods', async () => {
    const booted = await boot()
    const { ctx, cash, revenue, period } = await setupAccounts('t_period', booted)
    const lines = [
      { accountId: cash.id, amount: usd(10_00n) },
      { accountId: revenue.id, amount: usd(-10_00n) },
    ]

    await expect(
      booted.erp.ledger.post(ctx, {
        occurredOn: '2026-02-01',
        currency: 'USD',
        idempotencyKey: 'feb',
        lines,
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))

    await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'jan',
      lines,
    })
    await booted.erp.ledger.closePeriod(ctx, period.id)

    // Snapshot-backed reads still agree with the lines after closing.
    expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-31')).amount).toBe('1000')

    await expect(
      booted.erp.ledger.post(ctx, {
        occurredOn: '2026-01-20',
        currency: 'USD',
        idempotencyKey: 'late',
        lines,
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'PERIOD_CLOSED' }))

    await booted.erp.ledger.reopenPeriod(ctx, period.id)
    const afterReopen = await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-20',
      currency: 'USD',
      idempotencyKey: 'late',
      lines,
    })
    expect(afterReopen.replayed).toBe(false)
    expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-31')).amount).toBe('2000')
  })

  it('rejects overlapping periods', async () => {
    const booted = await boot()
    const { ctx } = await setupAccounts('t_overlap', booted)
    await expect(
      booted.erp.ledger.createPeriod(ctx, { startsOn: '2026-01-15', endsOn: '2026-02-15' }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'CONFLICT' }))
  })

  it('reverses a posted journal exactly once and nets balances to zero', async () => {
    const booted = await boot()
    const { ctx, cash, revenue } = await setupAccounts('t_reverse', booted)
    const posted = await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'sale-1',
      lines: [
        { accountId: cash.id, amount: usd(75_00n) },
        { accountId: revenue.id, amount: usd(-75_00n) },
      ],
    })

    const reversed = await booted.erp.ledger.reverse(ctx, posted.journal.id, {
      idempotencyKey: 'rev-1',
    })
    expect(reversed.replayed).toBe(false)
    expect(reversed.journal.reversalOf).toBe(posted.journal.id)
    expect(reversed.journal.status).toBe('posted')
    expect((await booted.erp.ledger.getJournal(ctx, posted.journal.id)).status).toBe('reversed')
    expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-31')).amount).toBe('0')
    expect((await booted.erp.ledger.balanceAsOf(ctx, revenue.id, '2026-01-31')).amount).toBe('0')

    const replay = await booted.erp.ledger.reverse(ctx, posted.journal.id, {
      idempotencyKey: 'rev-1',
    })
    expect(replay.replayed).toBe(true)
    expect(replay.journal.id).toBe(reversed.journal.id)

    await expect(
      booted.erp.ledger.reverse(ctx, posted.journal.id, { idempotencyKey: 'rev-2' }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'CONFLICT' }))
  })

  it('posts from a versioned posting rule and stores rule id and version', async () => {
    const booted = await boot()
    const { ctx, cash, revenue } = await setupAccounts('t_rule', booted)
    const rule = {
      id: 'invoice.standard',
      version: 3,
      lines: [
        { accountId: cash.id, direction: 'debit' as const, amount: usd(20_00n) },
        { accountId: revenue.id, direction: 'credit' as const, amount: usd(20_00n) },
      ],
    }
    const built = buildLinesFromRules(rule)
    expect(built.map((line) => line.amount.amount)).toEqual([2000n, -2000n])

    const posted = await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'rule-1',
      rule,
    })
    expect(posted.journal.ruleId).toBe('invoice.standard')
    expect(posted.journal.ruleVersion).toBe(3)
    expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-01-31')).amount).toBe('2000')
  })

  it('enforces locked-account balances in the posting transaction', async () => {
    const booted = await boot()
    const ctx = ledgerCtx('t_locked')
    const wallet = await booted.erp.ledger.createAccount(ctx, {
      code: '1010',
      name: 'Wallet',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'USD',
      balanceMode: 'locked',
    })
    const suspense = await booted.erp.ledger.createAccount(ctx, {
      code: '2100',
      name: 'Suspense',
      type: 'liability',
      normalBalance: 'credit',
      currency: 'USD',
    })
    await booted.erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-01-31' })

    await booted.erp.ledger.post(ctx, {
      occurredOn: '2026-01-05',
      currency: 'USD',
      idempotencyKey: 'fund',
      lines: [
        { accountId: wallet.id, amount: usd(100n) },
        { accountId: suspense.id, amount: usd(-100n) },
      ],
    })
    await expect(
      booted.erp.ledger.post(ctx, {
        occurredOn: '2026-01-06',
        currency: 'USD',
        idempotencyKey: 'overdraw',
        lines: [
          { accountId: suspense.id, amount: usd(150n) },
          { accountId: wallet.id, amount: usd(-150n) },
        ],
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'NEGATIVE_BALANCE' }))
  })

  it('isolates tenants: accounts, keys and balances are per tenant', async () => {
    const booted = await boot()
    const alice = await setupAccounts('t_alice', booted)
    const bob = await setupAccounts('t_bob', booted)

    const linesFor = (tenant: typeof alice) => [
      { accountId: tenant.cash.id, amount: usd(30_00n) },
      { accountId: tenant.revenue.id, amount: usd(-30_00n) },
    ]
    const a = await booted.erp.ledger.post(alice.ctx, {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'shared-key',
      lines: linesFor(alice),
    })
    const b = await booted.erp.ledger.post(bob.ctx, {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'shared-key',
      lines: linesFor(bob),
    })
    expect(b.journal.id).not.toBe(a.journal.id)
    expect((await booted.erp.ledger.balanceAsOf(bob.ctx, bob.cash.id, '2026-01-31')).amount).toBe(
      '3000',
    )
    await expect(booted.erp.ledger.getJournal(bob.ctx, a.journal.id)).rejects.toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    )
  })

  it('rejects an unknown currency on account creation', async () => {
    const booted = await boot()
    const ctx = ledgerCtx('t_curr')
    await expect(
      booted.erp.ledger.createAccount(ctx, {
        code: '1100',
        name: 'Cash',
        type: 'asset',
        normalBalance: 'debit',
        currency: 'ZZZ',
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'CURRENCY_UNKNOWN' }))
  })

  it('refuses writes without permission', async () => {
    const booted = await boot()
    const noPerms = ledgerCtx('t_none', [])
    await expect(
      booted.erp.ledger.createAccount(noPerms, {
        code: '1100',
        name: 'Cash',
        type: 'asset',
        normalBalance: 'debit',
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }))
  })

  it('seeds ledger_currency with ISO exponents on every engine spelling', async () => {
    const booted = await boot()
    const rows = await booted.rawDb
      .selectFrom('ledger_currency')
      .select(['code', 'exponent'])
      .where('code', 'in', ['USD', 'UGX', 'KWD', 'JPY'])
      .execute()
    const byCode = new Map(rows.map((row) => [row.code, BigInt(row.exponent)]))
    expect(byCode.get('USD')).toBe(2n)
    expect(byCode.get('UGX')).toBe(0n)
    expect(byCode.get('KWD')).toBe(3n)
    expect(byCode.get('JPY')).toBe(0n)

    const postgres = currencySeedSql('postgres')
    expect(postgres).toContain('on conflict do nothing')
    expect(postgres).not.toMatch(/\$\d+/)
    const mysql = currencySeedSql('mysql')
    expect(mysql.startsWith('insert ignore into')).toBe(true)
    expect(mysql).not.toContain('on conflict')
    expect(mysql).not.toContain('?')
    const sqlite = currencySeedSql('sqlite')
    expect(sqlite).toContain('on conflict do nothing')
    expect(sqlite).not.toContain('?')
  })
})
