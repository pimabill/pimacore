import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { bootSqlite, conformanceCtx } from './boot'

const enabled = process.env.PIMACORE_BENCH === '1'
const JOURNALS = 1_000

/**
 * Posting throughput on in-memory SQLite (the fastest engine we support, so
 * a floor not a ceiling). Run with PIMACORE_BENCH=1; numbers feed PLAN §5.6.
 */
describe.skipIf(!enabled)('posting benchmark (PIMACORE_BENCH=1)', () => {
  it(`posts ${JOURNALS} journals and reads balances`, async () => {
    const booted = await bootSqlite(true)
    const { erp, executor } = booted
    const ctx = conformanceCtx('t_bench')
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
    const period = await erp.ledger.createPeriod(ctx, {
      startsOn: '2026-01-01',
      endsOn: '2026-12-31',
    })

    const started = performance.now()
    for (let i = 0; i < JOURNALS; i += 1) {
      await erp.ledger.post(ctx, {
        occurredOn: '2026-06-15',
        currency: 'USD',
        idempotencyKey: `bench-${i}`,
        lines: [
          { accountId: cash.id, amount: Money.of(10_00n, 'USD') },
          { accountId: revenue.id, amount: Money.of(-10_00n, 'USD') },
        ],
      })
    }
    const postMs = performance.now() - started

    const readStarted = performance.now()
    const balance = await erp.ledger.balanceAsOf(ctx, cash.id, '2026-12-31')
    const trial = await erp.ledger.trialBalance(ctx, '2026-12-31')
    const readMs = performance.now() - readStarted

    expect(balance.amount).toBe((BigInt(JOURNALS) * 1000n).toString())
    expect(trial.length).toBe(2)

    // Pad to exactly 100k lines with one synthetic balanced journal, then time
    // the balance reads the way a period-end report would hit them.
    const bulkLines = 100_000 - JOURNALS * 2
    await executor.execute(
      `insert into ledger_journal (tenant_id, id, number, series, currency, occurred_on, period_id, status, reversal_of, rate, source_type, source_id, rule_id, rule_version, posted_at, posted_by)
       values ('t_bench', 'bulk-journal', '999999', 'GL', 'USD', '2026-06-15', '${period.id}', 'posted', null, null, null, null, null, null, '2026-06-15T12:00:00.000Z', 'u_conformance')`,
    )
    await executor.execute(
      `insert into ledger_line (tenant_id, id, journal_id, account_id, amount_minor, currency, memo)
       with recursive seq(n) as (select 1 union all select n + 1 from seq where n < ${bulkLines})
       select 't_bench', 'bulk-' || n, 'bulk-journal',
              case when n % 2 = 1 then '${cash.id}' else '${revenue.id}' end,
              case when n % 2 = 1 then 1 else -1 end, 'USD', null from seq`,
    )
    const bigReadStarted = performance.now()
    const bigBalance = await erp.ledger.balanceAsOf(ctx, cash.id, '2026-12-31')
    const bigTrial = await erp.ledger.trialBalance(ctx, '2026-12-31')
    const bigReadMs = performance.now() - bigReadStarted
    expect(bigBalance.amount).toBe((BigInt(JOURNALS) * 1000n + BigInt(bulkLines / 2)).toString())
    expect(bigTrial.length).toBe(2)

    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        engine: 'sqlite',
        journals: JOURNALS,
        postMs: Math.round(postMs),
        perJournalMs: Math.round((postMs / JOURNALS) * 100) / 100,
        readMs: Math.round(readMs),
        linesAtRead: 100_000,
        read100kMs: Math.round(bigReadMs),
      }),
    )
  }, 180_000)
})
