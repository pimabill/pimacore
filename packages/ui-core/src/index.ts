/**
 * Framework-free building blocks for PimaCore interfaces: exact money
 * formatting and parsing, calendar dates, query options for TanStack Query,
 * and financial statements as table rows.
 *
 * @module @pimacore/ui-core
 */
export { addDays, type DateFormatOptions, formatDate, today } from './dates'
export {
  formatMinor,
  formatMoney,
  type MoneyFormatOptions,
  type ParseMoneyOptions,
  type ParseMoneyResult,
  parseMoney,
} from './money'
export {
  type OperationMutationOptions,
  type OperationQueryOptions,
  operationKey,
  operationMutation,
  operationQuery,
  pimacoreKey,
} from './query'
export {
  type AgingReportLike,
  type AgingTable,
  agingTable,
  type BalanceSheetLike,
  balanceSheetRows,
  defaultStatementLabels,
  type ProfitAndLossLike,
  profitAndLossRows,
  type ReportLineLike,
  type ReportSectionLike,
  type StatementLabels,
  type StatementOptions,
  type StatementRow,
} from './reports'
