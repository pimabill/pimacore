import type { Money } from '@pimacore/core'

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense'
export type NormalBalance = 'debit' | 'credit'

/**
 * `derived` accounts never take a lock when posting; their balance is the sum
 * of lines plus snapshots. `locked` accounts (wallets, credit limits) take the
 * row lock and are checked in the same transaction.
 */
export type BalanceMode = 'derived' | 'locked'

export type JournalStatus = 'pending' | 'posted' | 'reversed'
export type PeriodStatus = 'open' | 'closed'

export interface Account {
  readonly id: string
  readonly tenantId: string
  readonly code: string
  readonly name: string
  readonly type: AccountType
  readonly normalBalance: NormalBalance
  /** Null means the account accepts more than one currency. */
  readonly currency: string | null
  readonly parentId: string | null
  readonly postable: boolean
  readonly balanceMode: BalanceMode
}

export interface LedgerPeriod {
  readonly id: string
  readonly tenantId: string
  /** Inclusive `YYYY-MM-DD` bounds. */
  readonly startsOn: string
  readonly endsOn: string
  readonly status: PeriodStatus
  readonly closedAt: string | null
  readonly closedBy: string | null
}

export interface CreatePeriodInput {
  readonly startsOn: string
  readonly endsOn: string
}

export interface JournalLineInput {
  readonly accountId: string
  /** Signed minor units. A debit is positive, a credit negative. */
  readonly amount: Money
  readonly memo?: string
}

export interface JournalSource {
  readonly type: string
  readonly id: string
}

/**
 * One leg of a versioned posting rule. `amount` is a magnitude: the rule's
 * `direction` decides the sign, so a rule never smuggles a negative debit.
 */
export interface RuleLineInput {
  readonly accountId: string
  readonly direction: 'debit' | 'credit'
  readonly amount: Money
}

/**
 * A posting rule is data resolved by the caller (usually a document module):
 * `(documentType, taxCode, role) → (account, direction)`. The ledger stores
 * `id` + `version` on the journal, so a later rule change never alters
 * history. The ledger knows nothing about document types.
 */
export interface PostingRule {
  readonly id: string
  readonly version: number
  readonly lines: readonly RuleLineInput[]
}

export interface PostJournalInput {
  /** The accounting date, `YYYY-MM-DD`, used to pick the period. */
  readonly occurredOn: string
  readonly currency: string
  /**
   * The lines to post. Omit when `rule` is given — lines are then built from
   * the rule. Exactly one of `lines`/`rule` must produce the journal.
   */
  readonly lines?: readonly JournalLineInput[]
  /** Versioned posting rule that produces the lines. Stored on the journal. */
  readonly rule?: PostingRule
  readonly source?: JournalSource
  readonly idempotencyKey: string
  readonly series?: string
  readonly memo?: string
  /** FX rate used, stored verbatim as a decimal string. */
  readonly rate?: string
}

export interface Journal {
  readonly id: string
  readonly tenantId: string
  readonly number: string
  readonly series: string
  readonly currency: string
  readonly occurredOn: string
  readonly periodId: string
  readonly status: JournalStatus
  readonly reversalOf: string | null
  /** The journal that reversed this one; null while it stands. */
  readonly reversedBy: string | null
  readonly rate: string | null
  readonly source: JournalSource | null
  readonly postedAt: string
  readonly postedBy: string
  readonly ruleId: string | null
  readonly ruleVersion: number | null
  /** What the journal is for, as posted; a reversal reads "Reversal of" its original's number. */
  readonly memo: string | null
}

export interface ListJournalsFilter {
  /** Only journals with a line on this account. */
  readonly accountId?: string
  /** Inclusive, on the journal's date. */
  readonly from?: string
  /** Inclusive, on the journal's date. */
  readonly to?: string
  readonly series?: string
  readonly sourceType?: string
  readonly sourceId?: string
  readonly status?: JournalStatus
  /** 1 to 500; default 100. */
  readonly limit?: number
  readonly offset?: number
}

export interface AccountActivityInput {
  readonly accountId: string
  /** First day, inclusive. */
  readonly from: string
  /** Last day, inclusive. */
  readonly to: string
  /** Required for an account that accepts more than one currency. */
  readonly currency?: string
}

/** One line on the account, with the balance after it. Amounts are signed: debit positive. */
export interface AccountActivityLine {
  readonly journalId: string
  readonly series: string
  readonly number: string
  readonly occurredOn: string
  readonly source: JournalSource | null
  readonly memo: string | null
  readonly amount: Money
  readonly balance: Money
}

/** An account's lines over a date range, from its opening to its closing balance. */
export interface AccountActivity {
  readonly accountId: string
  readonly currency: string
  readonly from: string
  readonly to: string
  /** The balance at the end of the day before `from`. */
  readonly opening: Money
  /** The sum of the debit lines. */
  readonly debits: Money
  /** The sum of the credit lines, as a positive amount. */
  readonly credits: Money
  /** The balance at the end of `to`. */
  readonly closing: Money
  /** In date order, then the order they were posted. */
  readonly lines: readonly AccountActivityLine[]
}

export interface AccountBalance {
  readonly accountId: string
  readonly currency: string
  readonly amount: string
}

export interface TrialBalanceRow {
  readonly accountId: string
  readonly code: string
  readonly name: string
  readonly type: AccountType
  readonly currency: string
  /** Minor units as a string; debit side of the signed balance. */
  readonly debit: string
  /** Minor units as a string; credit side of the signed balance. */
  readonly credit: string
}

export interface CreateAccountInput {
  readonly code: string
  readonly name: string
  readonly type: AccountType
  readonly normalBalance: NormalBalance
  /** Omit or pass null for an account that accepts more than one currency. */
  readonly currency?: string | null
  readonly parentId?: string | null
  readonly balanceMode?: BalanceMode
}

export interface ReverseJournalInput {
  readonly idempotencyKey: string
  /** Defaults to the original journal's date. */
  readonly occurredOn?: string
}

export interface PostResult {
  readonly journal: Journal
  /** True when the idempotency key had already been used. */
  readonly replayed: boolean
}

export interface JournalLine {
  readonly id: string
  readonly accountId: string
  readonly amount: Money
  readonly memo: string | null
}

/** One mismatch found by `verify`. */
export interface LedgerIssue {
  readonly kind: 'journal_unbalanced' | 'journal_pending' | 'snapshot_mismatch'
  readonly message: string
  readonly details: Readonly<Record<string, string>>
}

export interface LedgerVerifyResult {
  readonly valid: boolean
  readonly journalsChecked: number
  readonly snapshotsChecked: number
  readonly issues: readonly LedgerIssue[]
}

/** One account on a financial report. */
export interface ReportLine {
  readonly accountId: string
  readonly code: string
  readonly name: string
  /** For building a tree: the account's parent, if any. */
  readonly parentId: string | null
  /**
   * Minor units as a string, in the section's natural sign: income,
   * liabilities and equity are positive when in credit, assets and expenses
   * when in debit. A contra account (refunds under income) shows negative.
   */
  readonly amount: string
}

export interface ReportSection {
  readonly type: AccountType
  /** Accounts with a non-zero amount, sorted by code. */
  readonly lines: readonly ReportLine[]
  /** Sum of `lines`, minor units as a string. */
  readonly total: string
}

export interface ProfitAndLossInput {
  /** First day, `YYYY-MM-DD`, inclusive. */
  readonly from: string
  /** Last day, `YYYY-MM-DD`, inclusive. */
  readonly to: string
  readonly currency: string
}

/** Income and expenses over a date range, in one currency. */
export interface ProfitAndLoss {
  readonly currency: string
  readonly from: string
  readonly to: string
  readonly income: ReportSection
  readonly expenses: ReportSection
  /** `income.total - expenses.total`: positive is a profit. */
  readonly netIncome: string
}

export interface BalanceSheetInput {
  /** `YYYY-MM-DD`, inclusive. */
  readonly asOf: string
  readonly currency: string
}

/** Assets, liabilities and equity at the end of a date, in one currency. */
export interface BalanceSheet {
  readonly currency: string
  readonly asOf: string
  readonly assets: ReportSection
  readonly liabilities: ReportSection
  readonly equity: ReportSection
  /**
   * Income less expenses not yet closed to an equity account: everything
   * posted to income and expense accounts up to `asOf`.
   */
  readonly currentEarnings: string
  /** `liabilities.total + equity.total + currentEarnings`. */
  readonly totalLiabilitiesAndEquity: string
  /** True when `assets.total` equals `totalLiabilitiesAndEquity`. */
  readonly balanced: boolean
}
