import { readdir, readFile } from 'node:fs/promises'
import { type Ctx, ErpError, invalidInput, knownErrorCodes, Money } from '@pimacore/core'
import type { LedgerService } from '@pimacore/ledger'
import { parseVector, type Vector, type VectorAmount } from './vectors'

export interface VectorRunResult {
  /** Journals actually created (replays excluded). */
  readonly journals: number
  /** Signed minor-unit balance per account code at the vector's year end. */
  readonly balances: ReadonlyMap<string, bigint>
}

function toMinorUnits(value: VectorAmount, vectorName: string): bigint {
  try {
    return BigInt(value)
  } catch {
    throw invalidInput(`Vector ${vectorName} has a non-integer amount: ${String(value)}.`, {
      amount: value,
    })
  }
}

/**
 * The runner's chart convention: account codes are created on demand from
 * their first digit (1 asset/debit, 2 liability/credit, 3 equity/credit,
 * 4 income/credit, 5 expense/debit), all in the vector's currency. Vectors
 * stay plain JSON; the convention is part of the runner, not the format.
 */
function accountKindForCode(code: string): {
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense'
  normalBalance: 'debit' | 'credit'
} {
  switch (code.charAt(0)) {
    case '2':
      return { type: 'liability', normalBalance: 'credit' }
    case '3':
      return { type: 'equity', normalBalance: 'credit' }
    case '4':
      return { type: 'income', normalBalance: 'credit' }
    case '5':
      return { type: 'expense', normalBalance: 'debit' }
    default:
      return { type: 'asset', normalBalance: 'debit' }
  }
}

function yearOf(value: string, fallback: number): number {
  const year = Number.parseInt(value.slice(0, 4), 10)
  return Number.isInteger(year) && year > 0 ? year : fallback
}

function failed(message: string, details?: Record<string, unknown>): ErpError {
  return new ErpError({
    code: knownErrorCodes.INVALID_INPUT,
    message,
    fix: 'Fix the vector or the expectation mismatch it reports.',
    ...(details === undefined ? {} : { details }),
  })
}

/**
 * Execute one vector against a booted ledger service. The database must be
 * fresh (accounts and periods are created by the runner); the caller owns
 * boot, migrations and the fixed clock.
 */
export async function runVector(
  ledger: LedgerService,
  ctx: Ctx,
  vector: Vector,
): Promise<VectorRunResult> {
  const periodStep = vector.steps.find(
    (step): step is Extract<(typeof vector.steps)[number], { period: string }> =>
      step.op === 'close-period' || step.op === 'reopen-period',
  )
  const defaultYear = periodStep === undefined ? 2026 : yearOf(periodStep.period, 2026)

  const accountIdByCode = new Map<string, string>()
  const ensureAccount = async (code: string): Promise<string> => {
    const existing = accountIdByCode.get(code)
    if (existing !== undefined) return existing
    const kind = accountKindForCode(code)
    const account = await ledger.createAccount(ctx, {
      code,
      name: `Account ${code}`,
      type: kind.type,
      normalBalance: kind.normalBalance,
      currency: vector.currency,
    })
    accountIdByCode.set(code, account.id)
    return account.id
  }

  const periodIdByYear = new Map<number, string>()
  const ensurePeriod = async (year: number): Promise<string> => {
    const existing = periodIdByYear.get(year)
    if (existing !== undefined) return existing
    const period = await ledger.createPeriod(ctx, {
      startsOn: `${year}-01-01`,
      endsOn: `${year}-12-31`,
    })
    periodIdByYear.set(year, period.id)
    return period.id
  }

  let journals = 0
  const journalIdByKey = new Map<string, string>()

  for (const step of vector.steps) {
    if (step.op === 'post') {
      const occurredOn = step.occurredOn ?? `${defaultYear}-06-15`
      await ensurePeriod(yearOf(occurredOn, defaultYear))
      const lines = []
      for (const line of step.lines) {
        const hasDebit = line.debit !== undefined
        const hasCredit = line.credit !== undefined
        if (hasDebit === hasCredit) {
          throw failed(
            `Vector ${vector.name} line for ${line.account} needs exactly one of debit/credit.`,
            {
              account: line.account,
            },
          )
        }
        const accountId = await ensureAccount(line.account)
        const magnitude = Money.of(
          toMinorUnits(
            hasDebit ? (line.debit as VectorAmount) : (line.credit as VectorAmount),
            vector.name,
          ),
          vector.currency,
        )
        lines.push({ accountId, amount: hasDebit ? magnitude : magnitude.negate() })
      }
      const result = await ledger.post(ctx, {
        occurredOn,
        currency: vector.currency,
        idempotencyKey: step.key,
        lines,
      })
      if (step.expect === 'replayed' && !result.replayed) {
        throw failed(
          `Vector ${vector.name} step ${step.key} was expected to replay but posted anew.`,
          {
            key: step.key,
          },
        )
      }
      if (step.expect === 'posted' && result.replayed) {
        throw failed(`Vector ${vector.name} step ${step.key} was expected to post but replayed.`, {
          key: step.key,
        })
      }
      if (!result.replayed) journals += 1
      journalIdByKey.set(step.key, result.journal.id)
    } else if (step.op === 'reverse') {
      const targetId = journalIdByKey.get(step.of)
      if (targetId === undefined) {
        throw failed(`Vector ${vector.name} reverses unknown key ${step.of}.`, { of: step.of })
      }
      const occurredOn = step.occurredOn ?? `${defaultYear}-06-15`
      await ensurePeriod(yearOf(occurredOn, defaultYear))
      const result = await ledger.reverse(ctx, targetId, {
        idempotencyKey: step.key,
        ...(step.occurredOn === undefined ? {} : { occurredOn: step.occurredOn }),
      })
      if (!result.replayed) journals += 1
      journalIdByKey.set(step.key, result.journal.id)
    } else if (step.op === 'close-period') {
      await ledger.closePeriod(ctx, await ensurePeriod(yearOf(step.period, defaultYear)))
    } else {
      await ledger.reopenPeriod(ctx, await ensurePeriod(yearOf(step.period, defaultYear)))
    }
  }

  const balances = new Map<string, bigint>()
  for (const code of accountIdByCode.keys()) {
    const accountId = accountIdByCode.get(code) as string
    const balance = await ledger.balanceAsOf(
      ctx,
      accountId,
      `${defaultYear}-12-31`,
      vector.currency,
    )
    balances.set(code, BigInt(balance.amount))
  }

  if (vector.expect?.journals !== undefined && vector.expect.journals !== journals) {
    throw failed(
      `Vector ${vector.name} expected ${vector.expect.journals} journals but created ${journals}.`,
      { journals },
    )
  }
  for (const [code, expected] of Object.entries(vector.expect?.balances ?? {})) {
    const actual = balances.get(code)
    const wanted = toMinorUnits(expected, vector.name)
    if (actual !== wanted) {
      throw failed(
        `Vector ${vector.name} expected account ${code} balance ${wanted} but got ${actual ?? 'none'}.`,
        { account: code, expected: wanted.toString(), actual: actual?.toString() ?? null },
      )
    }
  }

  return { journals, balances }
}

/** Read and parse every `*.json` vector in a directory, sorted by name. */
export async function readVectors(dir: string): Promise<Vector[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith('.json')).sort()
  const vectors: Vector[] = []
  for (const file of files) {
    vectors.push(parseVector(await readFile(`${dir}/${file}`, 'utf8')))
  }
  return vectors
}
