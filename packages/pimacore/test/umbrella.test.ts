import { Money, ctx as makeCtx } from '@pimacore/core'
import { openSqlite } from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { createErp, ledger } from '../src/index'

async function bootUmbrella() {
  const { executor } = openSqlite()
  const erp = await createErp({ db: executor, modules: [ledger()] })
  return { executor, erp }
}

describe('umbrella createErp', () => {
  it('installs audit and fields, wires the outbox and migrates', async () => {
    const booted = await bootUmbrella()
    const { erp } = booted

    const report = await erp.migrate()
    expect(report.applied.length).toBeGreaterThan(0)
    // Re-running is a no-op: every step is recorded.
    expect((await erp.migrate()).applied).toEqual([])

    const ctx = makeCtx({
      actor: { id: 'u_tester', type: 'user' },
      permissions: [
        'ledger.read',
        'ledger.post',
        'ledger.account.write',
        'ledger.period.write',
        'audit.read',
        'audit.verify',
        'fields.read',
      ],
    })
    const cash = await erp.ledger.createAccount(ctx, {
      code: '1100',
      name: 'Cash',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'USD',
    })
    const revenue = await erp.ledger.createAccount(ctx, {
      code: '4000',
      name: 'Revenue',
      type: 'income',
      normalBalance: 'credit',
      currency: 'USD',
    })
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-01-31' })
    const posted = await erp.ledger.post(ctx, {
      occurredOn: '2026-01-15',
      currency: 'USD',
      idempotencyKey: 'inv-1',
      lines: [
        { accountId: cash.id, amount: Money.of(100n, 'USD') },
        { accountId: revenue.id, amount: Money.of(-100n, 'USD') },
      ],
    })
    expect(posted.journal.status).toBe('posted')

    // The auto-installed audit module recorded the mutations.
    expect(await erp.audit.verify(ctx)).toEqual({ valid: true })
    expect((await erp.audit.timeline(ctx, 'ledger_journal', posted.journal.id)).length).toBe(1)
    // The auto-installed fields module is present.
    expect(await erp.fields.listDefinitions(ctx, 'document')).toEqual([])
    // withTx handles keep migrate().
    expect(typeof erp.withTx(booted.executor).migrate).toBe('function')
  })
})
