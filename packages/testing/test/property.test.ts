import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { bootSqlite, conformanceCtx } from './boot'

/** Deterministic PRNG so a property failure is reproducible from the seed. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('ledger property: random postings and reversals', () => {
  it('keeps journals balanced and balances rebuildable after closing periods', async () => {
    const booted = await bootSqlite(true)
    const { erp } = booted
    const ctx = conformanceCtx('t_property')
    const rand = mulberry32(42)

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
    const expense = await erp.ledger.createAccount(ctx, {
      code: '5100',
      name: 'Rent',
      type: 'expense',
      normalBalance: 'debit',
      currency: 'USD',
    })
    const period2026 = await erp.ledger.createPeriod(ctx, {
      startsOn: '2026-01-01',
      endsOn: '2026-12-31',
    })
    const period2027 = await erp.ledger.createPeriod(ctx, {
      startsOn: '2027-01-01',
      endsOn: '2027-12-31',
    })

    const model = new Map<string, bigint>([
      [cash.id, 0n],
      [revenue.id, 0n],
      [expense.id, 0n],
    ])
    const postedInputs: {
      key: string
      lines: { accountId: string; amount: Money }[]
      journalId: string
      occurredOn: string
    }[] = []
    const reversed = new Set<string>()

    const randomDateIn = (year: number): string => {
      const month = 1 + Math.floor(rand() * 12)
      const day = 1 + Math.floor(rand() * 28)
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    }

    async function runPhase(year: number, operations: number): Promise<void> {
      for (let i = 0; i < operations; i += 1) {
        const roll = rand()
        const candidates = postedInputs.filter((p) => !reversed.has(p.journalId))
        if (roll < 0.2 && candidates.length > 0) {
          const target = candidates[
            Math.floor(rand() * candidates.length)
          ] as (typeof postedInputs)[number]
          const result = await erp.ledger.reverse(ctx, target.journalId, {
            idempotencyKey: `prop-rev-${target.key}`,
            occurredOn: randomDateIn(year),
          })
          expect(result.replayed).toBe(false)
          reversed.add(target.journalId)
          for (const line of target.lines) {
            model.set(line.accountId, (model.get(line.accountId) ?? 0n) - line.amount.amount)
          }
        } else if (roll < 0.3 && postedInputs.length > 0) {
          const prior = postedInputs[
            Math.floor(rand() * postedInputs.length)
          ] as (typeof postedInputs)[number]
          const replay = await erp.ledger.post(ctx, {
            occurredOn: prior.occurredOn,
            currency: 'USD',
            idempotencyKey: prior.key,
            lines: prior.lines,
          })
          expect(replay.replayed).toBe(true)
          expect(replay.journal.id).toBe(prior.journalId)
        } else {
          const amount = BigInt(1 + Math.floor(rand() * 1_000_000))
          const debitAccount = rand() < 0.5 ? cash.id : expense.id
          const occurredOn = randomDateIn(year)
          const key = `prop-${year}-${postedInputs.length}`
          const lines = [
            { accountId: debitAccount, amount: Money.of(amount, 'USD') },
            { accountId: revenue.id, amount: Money.of(-amount, 'USD') },
          ]
          const result = await erp.ledger.post(ctx, {
            occurredOn,
            currency: 'USD',
            idempotencyKey: key,
            lines,
          })
          expect(result.replayed).toBe(false)
          postedInputs.push({ key, lines, journalId: result.journal.id, occurredOn })
          for (const line of lines) {
            model.set(line.accountId, (model.get(line.accountId) ?? 0n) + line.amount.amount)
          }
        }
      }
    }

    await runPhase(2026, 120)
    await erp.ledger.closePeriod(ctx, period2026.id)
    const at2026 = new Map<string, string>()
    for (const accountId of model.keys()) {
      at2026.set(accountId, (await erp.ledger.balanceAsOf(ctx, accountId, '2026-12-31')).amount)
    }

    await runPhase(2027, 80)
    await erp.ledger.closePeriod(ctx, period2027.id)
    await erp.ledger.rebuild(ctx)

    // Rebuild/snapshots must reproduce the line-derived model exactly.
    for (const [accountId, expected] of model) {
      const actual = await erp.ledger.balanceAsOf(ctx, accountId, '2027-12-31')
      expect(actual.amount).toBe(expected.toString())
    }
    // Untouched after rebuild: the 2026 snapshot answers are unchanged.
    for (const [accountId, before] of at2026) {
      const afterRebuild = await erp.ledger.balanceAsOf(ctx, accountId, '2026-12-31')
      expect(afterRebuild.amount).toBe(before)
    }

    // Every currency column of the trial balance sums to zero.
    const trial = await erp.ledger.trialBalance(ctx, '2027-12-31')
    const debitTotal = trial.reduce((sum, row) => sum + BigInt(row.debit), 0n)
    const creditTotal = trial.reduce((sum, row) => sum + BigInt(row.credit), 0n)
    expect(debitTotal).toBe(creditTotal)
    expect(auditTrialNetZero(trial)).toBe(0n)
  }, 60_000)
})

function auditTrialNetZero(rows: readonly { debit: string; credit: string }[]): bigint {
  return rows.reduce((sum, row) => sum + BigInt(row.debit) - BigInt(row.credit), 0n)
}
