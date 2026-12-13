import { ErpError, knownErrorCodes } from '@pimacore/core'
import type { JournalLineInput } from './types'

/**
 * The L1 balance invariant: enforced in code on every engine, before any SQL
 * is written. The database guard (where the engine has one) is a second line.
 */
export function assertBalanced(lines: readonly JournalLineInput[]): void {
  if (lines.length < 2) {
    throw new ErpError({
      code: knownErrorCodes.JOURNAL_UNBALANCED,
      message: `A journal needs at least two lines, received ${lines.length}.`,
      fix: 'Add the counter-entry. Every posting debits exactly what it credits.',
      details: { lines: lines.length },
    })
  }

  let currency: string | undefined
  let total = 0n

  for (const [index, line] of lines.entries()) {
    if (line.amount.isZero()) {
      throw new ErpError({
        code: knownErrorCodes.JOURNAL_UNBALANCED,
        message: `Line ${index} is zero.`,
        fix: 'Remove the line. A zero line adds nothing and hides intent.',
        details: { index, accountId: line.accountId },
      })
    }

    if (currency === undefined) {
      currency = line.amount.currency
    } else if (line.amount.currency !== currency) {
      throw new ErpError({
        code: knownErrorCodes.JOURNAL_UNBALANCED,
        message: `Line ${index} is ${line.amount.currency}, the journal is ${currency}.`,
        fix: 'Balanced journals are per currency. Post a separate journal for each currency.',
        details: { index, expected: currency, received: line.amount.currency },
      })
    }

    total += line.amount.amount
  }

  if (total !== 0n) {
    throw new ErpError({
      code: knownErrorCodes.JOURNAL_UNBALANCED,
      message: `Journal is off by ${total} minor units of ${currency ?? 'unknown'}.`,
      fix: 'Adjust the lines until debits equal credits. The sum must be exactly zero.',
      details: { currency, imbalance: total.toString() },
    })
  }
}

/** Sum lines per currency. Useful for tests, vectors and diagnostics. */
export function balanceByCurrency(lines: readonly JournalLineInput[]): Map<string, bigint> {
  const totals = new Map<string, bigint>()
  for (const line of lines) {
    const current = totals.get(line.amount.currency) ?? 0n
    totals.set(line.amount.currency, current + line.amount.amount)
  }
  return totals
}
