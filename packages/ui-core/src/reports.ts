import { type CurrencyRegistry, Money } from '@pimacore/core'

// Structural shapes of the ledger and documents reports, as the client returns
// them, so this package needs neither on the page.

export interface ReportLineLike {
  readonly accountId: string
  readonly code: string
  readonly name: string
  readonly parentId: string | null
  readonly amount: string
}

export interface ReportSectionLike {
  readonly lines: readonly ReportLineLike[]
  readonly total: string
}

export interface ProfitAndLossLike {
  readonly currency: string
  readonly income: ReportSectionLike
  readonly expenses: ReportSectionLike
  readonly netIncome: string
}

export interface BalanceSheetLike {
  readonly currency: string
  readonly assets: ReportSectionLike
  readonly liabilities: ReportSectionLike
  readonly equity: ReportSectionLike
  readonly currentEarnings: string
  readonly totalLiabilitiesAndEquity: string
}

export interface AgingReportLike {
  readonly buckets: readonly { readonly label: string }[]
  readonly rows: readonly {
    readonly partyId: string
    readonly partyName: string | null
    readonly currency: string
    readonly amounts: readonly string[]
    readonly total: string
    readonly documents: number
  }[]
  readonly totals: readonly {
    readonly currency: string
    readonly amounts: readonly string[]
    readonly total: string
  }[]
}

/** One row of a financial statement, ready to render as a table row. */
export interface StatementRow {
  /** Stable, for React keys and the like. */
  readonly key: string
  /** `section` heads a group; `account` is one account; `total` closes a group; `grand-total` ends the statement. */
  readonly kind: 'section' | 'account' | 'total' | 'grand-total'
  readonly label: string
  /** The account code, on account rows. */
  readonly code: string | null
  readonly accountId: string | null
  /** Indent level: sections and totals are 0, accounts 1 and deeper under a parent account. */
  readonly depth: number
  /** Null on section headings. */
  readonly amount: Money | null
}

export interface StatementLabels {
  readonly income: string
  readonly expenses: string
  readonly totalIncome: string
  readonly totalExpenses: string
  readonly netIncome: string
  readonly assets: string
  readonly liabilities: string
  readonly equity: string
  readonly totalAssets: string
  readonly totalLiabilities: string
  readonly totalEquity: string
  readonly currentEarnings: string
  readonly totalLiabilitiesAndEquity: string
}

export const defaultStatementLabels: StatementLabels = {
  income: 'Income',
  expenses: 'Expenses',
  totalIncome: 'Total income',
  totalExpenses: 'Total expenses',
  netIncome: 'Net income',
  assets: 'Assets',
  liabilities: 'Liabilities',
  equity: 'Equity',
  totalAssets: 'Total assets',
  totalLiabilities: 'Total liabilities',
  totalEquity: 'Total equity',
  currentEarnings: 'Current earnings',
  totalLiabilitiesAndEquity: 'Total liabilities and equity',
}

export interface StatementOptions {
  /** Translate or rename any label. */
  readonly labels?: Partial<StatementLabels> | undefined
  readonly registry?: CurrencyRegistry | undefined
}

/** A profit and loss statement as rows: income, expenses, net income. */
export function profitAndLossRows(
  report: ProfitAndLossLike,
  options: StatementOptions = {},
): StatementRow[] {
  const labels = { ...defaultStatementLabels, ...options.labels }
  const money = (minor: string) => Money.of(minor, report.currency, options.registry)
  return [
    ...section('income', labels.income, labels.totalIncome, report.income, money),
    ...section('expenses', labels.expenses, labels.totalExpenses, report.expenses, money),
    grandTotal('net-income', labels.netIncome, money(report.netIncome)),
  ]
}

/**
 * A balance sheet as rows. Current earnings (income less expenses not yet
 * closed to equity) shows as a line under equity, so the equity total and the
 * grand total agree with the report.
 */
export function balanceSheetRows(
  report: BalanceSheetLike,
  options: StatementOptions = {},
): StatementRow[] {
  const labels = { ...defaultStatementLabels, ...options.labels }
  const money = (minor: string) => Money.of(minor, report.currency, options.registry)
  const equityTotal = money(report.equity.total).plus(money(report.currentEarnings))
  // The equity section without its total: current earnings goes in before it.
  const equityRows = section('equity', labels.equity, labels.totalEquity, report.equity, money)
  return [
    ...section('assets', labels.assets, labels.totalAssets, report.assets, money),
    ...section(
      'liabilities',
      labels.liabilities,
      labels.totalLiabilities,
      report.liabilities,
      money,
    ),
    ...equityRows.slice(0, -1),
    row({
      key: 'equity:current-earnings',
      kind: 'account',
      label: labels.currentEarnings,
      depth: 1,
      amount: money(report.currentEarnings),
    }),
    row({ key: 'equity:total', kind: 'total', label: labels.totalEquity, amount: equityTotal }),
    grandTotal(
      'total-liabilities-and-equity',
      labels.totalLiabilitiesAndEquity,
      money(report.totalLiabilitiesAndEquity),
    ),
  ]
}

/** An aging report as a table: one column per bucket, `Money` in every cell. */
export interface AgingTable {
  readonly columns: readonly { readonly key: string; readonly label: string }[]
  readonly rows: readonly {
    readonly key: string
    readonly partyId: string
    /** Null when the party is no longer known. */
    readonly partyName: string | null
    readonly currency: string
    readonly cells: readonly Money[]
    readonly total: Money
    readonly documents: number
  }[]
  readonly totals: readonly {
    readonly key: string
    readonly currency: string
    readonly cells: readonly Money[]
    readonly total: Money
  }[]
}

export function agingTable(
  report: AgingReportLike,
  options: { readonly registry?: CurrencyRegistry | undefined } = {},
): AgingTable {
  const money = (minor: string, currency: string) => Money.of(minor, currency, options.registry)
  return {
    columns: report.buckets.map((bucket, index) => ({
      key: `bucket-${index}`,
      label: bucket.label,
    })),
    rows: report.rows.map((entry) => ({
      key: `${entry.partyId}:${entry.currency}`,
      partyId: entry.partyId,
      partyName: entry.partyName,
      currency: entry.currency,
      cells: entry.amounts.map((amount) => money(amount, entry.currency)),
      total: money(entry.total, entry.currency),
      documents: entry.documents,
    })),
    totals: report.totals.map((entry) => ({
      key: `total:${entry.currency}`,
      currency: entry.currency,
      cells: entry.amounts.map((amount) => money(amount, entry.currency)),
      total: money(entry.total, entry.currency),
    })),
  }
}

function section(
  id: string,
  label: string,
  totalLabel: string,
  report: ReportSectionLike,
  money: (minor: string) => Money,
): StatementRow[] {
  return [
    row({ key: `${id}:section`, kind: 'section', label, amount: null }),
    ...accountTree(report.lines).map(({ line, depth }) =>
      row({
        key: `${id}:${line.accountId}`,
        kind: 'account',
        label: line.name,
        code: line.code,
        accountId: line.accountId,
        depth,
        amount: money(line.amount),
      }),
    ),
    row({ key: `${id}:total`, kind: 'total', label: totalLabel, amount: money(report.total) }),
  ]
}

/** Lines in code order, each child right after its parent, one level deeper. */
function accountTree(lines: readonly ReportLineLike[]): { line: ReportLineLike; depth: number }[] {
  const ids = new Set(lines.map((line) => line.accountId))
  const children = new Map<string | null, ReportLineLike[]>()
  for (const line of lines) {
    const parent = line.parentId !== null && ids.has(line.parentId) ? line.parentId : null
    children.set(parent, [...(children.get(parent) ?? []), line])
  }
  const ordered: { line: ReportLineLike; depth: number }[] = []
  const visit = (parent: string | null, depth: number) => {
    const group = [...(children.get(parent) ?? [])].sort((a, b) => a.code.localeCompare(b.code))
    for (const line of group) {
      ordered.push({ line, depth })
      visit(line.accountId, depth + 1)
    }
  }
  visit(null, 1)
  return ordered
}

function grandTotal(key: string, label: string, amount: Money): StatementRow {
  return row({ key, kind: 'grand-total', label, amount })
}

function row(fields: {
  key: string
  kind: StatementRow['kind']
  label: string
  amount: Money | null
  code?: string
  accountId?: string
  depth?: number
}): StatementRow {
  return {
    key: fields.key,
    kind: fields.kind,
    label: fields.label,
    code: fields.code ?? null,
    accountId: fields.accountId ?? null,
    depth: fields.depth ?? 0,
    amount: fields.amount,
  }
}
