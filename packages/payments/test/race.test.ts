import { FixedClock, Money } from '@pimacore/core'
import { bootErp, engineUrls, openMysql, openPostgres, type TestDatabase } from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { buildPaymentsModules, paymentsCtx } from './boot'

const clock = new FixedClock('2026-06-15T12:00:00.000Z')

/**
 * Two requests carrying one idempotency key arrive together, as when a
 * client retries before the first answer comes back. One records the
 * payment; the other must be told to retry the whole transaction, and that
 * retry must replay the original payment rather than fail.
 */
async function sameKeyRace(db: TestDatabase): Promise<void> {
  const erp = await bootErp({ db, modules: buildPaymentsModules(), clock })
  const ctx = paymentsCtx('u_cashier')
  try {
    const party = await erp.parties.create(ctx, {
      kind: 'organisation',
      displayName: 'Lakeside Ridge School',
      roles: ['customer'],
    })
    const bank = await erp.ledger.createAccount(ctx, {
      code: '1010',
      name: 'Bank',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'UGX',
    })
    const suspense = await erp.ledger.createAccount(ctx, {
      code: '1900',
      name: 'Payments clearing',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'UGX',
    })
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    await erp.settings.set(ctx, 'payments.bank_account_id', bank.id)
    await erp.settings.set(ctx, 'payments.suspense_account_id', suspense.id)

    const record = () =>
      db.inTransaction((tx) =>
        erp.withTx(tx).payments.record(ctx, {
          partyId: party.id,
          direction: 'in',
          amount: Money.of(3_610_800n, 'UGX'),
          occurredOn: '2026-06-15',
          method: 'bank',
          reference: 'EFT 4471029',
          idempotencyKey: 'receipt-4471029',
        }),
      )

    const settled = await Promise.allSettled([record(), record()])
    const fulfilled = settled.filter((s) => s.status === 'fulfilled')
    const rejected = settled.filter((s) => s.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const reason = (rejected[0] as PromiseRejectedResult).reason as {
      code?: string
      retryable?: boolean
    }
    expect(reason.code).toBe('RETRYABLE_CONFLICT')
    expect(reason.retryable).toBe(true)

    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof record>>>)
      .value
    const retried = await record()
    expect(retried.id).toBe(winner.id)
    expect((await erp.ledger.balanceAsOf(ctx, bank.id, '2026-12-31', 'UGX')).amount).toBe('3610800')
    expect((await erp.payments.verify(ctx)).valid).toBe(true)
  } finally {
    await db.close()
  }
}

describe.skipIf(engineUrls.postgres === undefined)('payment idempotency races on postgres', () => {
  it('turns a same-key race into a retry that replays the payment', async () => {
    if (engineUrls.postgres === undefined) return
    await sameKeyRace(await openPostgres(engineUrls.postgres))
  }, 60_000)
})

describe.skipIf(engineUrls.mysql === undefined)('payment idempotency races on mysql', () => {
  it('turns a same-key race into a retry that replays the payment', async () => {
    if (engineUrls.mysql === undefined) return
    await sameKeyRace(await openMysql(engineUrls.mysql))
  }, 60_000)
})
