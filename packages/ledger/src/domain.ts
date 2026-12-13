import { createHash } from 'node:crypto'
import { ErpError, invalidInput, knownErrorCodes } from '@pimacore/core'
import type {
  AccountType,
  BalanceSheet,
  JournalLineInput,
  JournalSource,
  NormalBalance,
  PostingRule,
  ProfitAndLoss,
  ReportLine,
  ReportSection,
  TrialBalanceRow,
} from './types'

/**
 * Pure ledger rules: no I/O, so each is tested directly and the same rule
 * applies on every engine before any SQL runs.
 */

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const

/**
 * The balance invariant: enforced in code on every engine, before any SQL is
 * written. The database guard (where the engine has one) is a second line.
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

/** Turn rule legs into signed journal lines. Balance is still asserted by `post`. */
export function buildLinesFromRules(rule: PostingRule): JournalLineInput[] {
  if (!Number.isInteger(rule.version) || rule.version < 1) {
    throw invalidInput(`Posting rule ${rule.id} has an invalid version: ${rule.version}.`, {
      ruleId: rule.id,
      version: rule.version,
    })
  }
  return rule.lines.map((line, index) => {
    if (line.amount.isZero()) {
      throw invalidInput(`Posting rule ${rule.id} line ${index} is zero.`, {
        ruleId: rule.id,
        index,
        accountId: line.accountId,
      })
    }
    const magnitude = line.amount.abs()
    return {
      accountId: line.accountId,
      amount: line.direction === 'debit' ? magnitude : magnitude.negate(),
    }
  })
}

export interface JournalHashInput {
  readonly occurredOn: string
  readonly currency: string
  readonly series: string
  readonly memo: string | null
  readonly rate: string | null
  readonly source: JournalSource | null
  readonly rule: PostingRule | undefined
  readonly reversalOf: string | null
  readonly lines: readonly JournalLineInput[]
}

/**
 * The idempotency fingerprint of a posting. Line order does not matter; any
 * other difference does, so a reused key with a different payload is caught.
 */
export function journalRequestHash(input: JournalHashInput): string {
  const lines = input.lines
    .map((line) => ({
      accountId: line.accountId,
      amount: line.amount.amount.toString(),
      currency: line.amount.currency,
      memo: line.memo ?? null,
    }))
    .sort((a, b) => {
      if (a.accountId !== b.accountId) return a.accountId < b.accountId ? -1 : 1
      if (a.amount !== b.amount) return a.amount < b.amount ? -1 : 1
      return 0
    })
  const canonical = {
    occurredOn: input.occurredOn,
    currency: input.currency,
    series: input.series,
    memo: input.memo,
    rate: input.rate,
    source: input.source,
    rule: input.rule === undefined ? null : { id: input.rule.id, version: input.rule.version },
    reversalOf: input.reversalOf,
    lines,
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/** Net change per account across a journal's lines. */
export function deltasByAccount(lines: readonly JournalLineInput[]): Map<string, bigint> {
  const deltas = new Map<string, bigint>()
  for (const line of lines) {
    deltas.set(line.accountId, (deltas.get(line.accountId) ?? 0n) + line.amount.amount)
  }
  return deltas
}

/** A locked account must stay on its normal side: debit accounts at or above zero. */
export function breachesNormalSide(normalBalance: NormalBalance, resulting: bigint): boolean {
  return normalBalance === 'debit' ? resulting < 0n : resulting > 0n
}

export function balanceKey(accountId: string, currency: string): string {
  return `${accountId}::${currency}`
}

export function splitBalanceKey(key: string): { accountId: string; currency: string } {
  const separator = key.lastIndexOf('::')
  return { accountId: key.slice(0, separator), currency: key.slice(separator + 2) }
}

export interface TrialBalanceAccount {
  readonly id: string
  readonly code: string
  readonly name: string
  readonly type: AccountType
}

/** Signed balances by account and currency, as trial balance rows sorted by code. */
export function trialBalanceRows(
  totals: ReadonlyMap<string, bigint>,
  accounts: ReadonlyMap<string, TrialBalanceAccount>,
): TrialBalanceRow[] {
  const rows: TrialBalanceRow[] = []
  for (const [key, amount] of totals) {
    if (amount === 0n) continue
    const { accountId, currency } = splitBalanceKey(key)
    const account = accounts.get(accountId)
    if (account === undefined) continue
    rows.push({
      accountId,
      code: account.code,
      name: account.name,
      type: account.type,
      currency,
      debit: amount > 0n ? amount.toString() : '0',
      credit: amount < 0n ? (-amount).toString() : '0',
    })
  }
  rows.sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1
    if (a.currency !== b.currency) return a.currency < b.currency ? -1 : 1
    return 0
  })
  return rows
}

/** Journal numbers are zero-padded to six digits, then grow as needed. */
export function formatJournalNumber(value: bigint): string {
  return value.toString().padStart(6, '0')
}

export interface ReportAccount {
  readonly id: string
  readonly code: string
  readonly name: string
  readonly type: AccountType
  readonly parentId: string | null
}

/** Debit-natured sections show the signed (debit-positive) amount; the rest flip it. */
const DEBIT_NATURED: ReadonlySet<AccountType> = new Set(['asset', 'expense'])

/**
 * One report section: the accounts of `type` with a non-zero signed total in
 * `currency`, in the section's natural sign, sorted by code.
 */
export function reportSection(
  type: AccountType,
  totals: ReadonlyMap<string, bigint>,
  accounts: ReadonlyMap<string, ReportAccount>,
  currency: string,
): ReportSection {
  const sign = DEBIT_NATURED.has(type) ? 1n : -1n
  const lines: ReportLine[] = []
  let total = 0n
  for (const [key, signed] of totals) {
    const { accountId, currency: lineCurrency } = splitBalanceKey(key)
    if (lineCurrency !== currency || signed === 0n) continue
    const account = accounts.get(accountId)
    if (account === undefined || account.type !== type) continue
    const amount = signed * sign
    total += amount
    lines.push({
      accountId,
      code: account.code,
      name: account.name,
      parentId: account.parentId,
      amount: amount.toString(),
    })
  }
  lines.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
  return { type, lines, total: total.toString() }
}

/** Income and expenses from movements over the range. */
export function profitAndLoss(
  input: { readonly from: string; readonly to: string; readonly currency: string },
  movements: ReadonlyMap<string, bigint>,
  accounts: ReadonlyMap<string, ReportAccount>,
): ProfitAndLoss {
  if (input.from > input.to) {
    throw invalidInput(`The report starts on ${input.from}, after it ends on ${input.to}.`, {
      from: input.from,
      to: input.to,
    })
  }
  const income = reportSection('income', movements, accounts, input.currency)
  const expenses = reportSection('expense', movements, accounts, input.currency)
  return {
    currency: input.currency,
    from: input.from,
    to: input.to,
    income,
    expenses,
    netIncome: (BigInt(income.total) - BigInt(expenses.total)).toString(),
  }
}

/** The balance sheet from balances at the date, with unclosed earnings shown under equity. */
export function balanceSheet(
  input: { readonly asOf: string; readonly currency: string },
  balances: ReadonlyMap<string, bigint>,
  accounts: ReadonlyMap<string, ReportAccount>,
): BalanceSheet {
  const assets = reportSection('asset', balances, accounts, input.currency)
  const liabilities = reportSection('liability', balances, accounts, input.currency)
  const equity = reportSection('equity', balances, accounts, input.currency)
  const income = BigInt(reportSection('income', balances, accounts, input.currency).total)
  const expenses = BigInt(reportSection('expense', balances, accounts, input.currency).total)
  const currentEarnings = income - expenses
  const totalLiabilitiesAndEquity =
    BigInt(liabilities.total) + BigInt(equity.total) + currentEarnings
  return {
    currency: input.currency,
    asOf: input.asOf,
    assets,
    liabilities,
    equity,
    currentEarnings: currentEarnings.toString(),
    totalLiabilitiesAndEquity: totalLiabilitiesAndEquity.toString(),
    balanced: BigInt(assets.total) === totalLiabilitiesAndEquity,
  }
}
