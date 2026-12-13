import type { CurrencyRegistry } from '@pimacore/core'
import {
  type BalanceSheetLike,
  balanceSheetRows,
  type ProfitAndLossLike,
  profitAndLossRows,
  type StatementLabels,
  type StatementRow,
} from '@pimacore/ui-core'
import type * as React from 'react'
import { Money } from '@/components/pimacore/money'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'

export interface StatementTableProps extends React.ComponentProps<'div'> {
  rows: readonly StatementRow[]
  locale?: string | undefined
  /** Show account codes beside names. Default true. */
  showCodes?: boolean
  /** Negatives in parentheses. Default true. */
  accounting?: boolean
  caption?: React.ReactNode
  /** Heading of the amount column. */
  amountLabel?: React.ReactNode
  /** Called with an account row when it is clicked, e.g. to open its ledger. */
  onAccountClick?: (row: StatementRow) => void
}

/** A financial statement: sections, accounts nested under their parent, totals. */
export function StatementTable({
  rows,
  locale,
  showCodes = true,
  accounting = true,
  caption,
  amountLabel = 'Amount',
  onAccountClick,
  className,
  ...props
}: StatementTableProps) {
  return (
    <div data-slot="statement-table" className={cn('w-full', className)} {...props}>
      <Table>
        {caption ? <TableCaption>{caption}</TableCaption> : null}
        <TableHeader className="sr-only">
          <TableRow>
            <TableHead>Account</TableHead>
            <TableHead className="text-right">{amountLabel}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow
              key={row.key}
              data-kind={row.kind}
              onClick={
                row.kind === 'account' && onAccountClick ? () => onAccountClick(row) : undefined
              }
              className={cn(
                'hover:bg-transparent',
                row.kind === 'section' && 'border-b-0',
                row.kind === 'account' && 'border-b-0',
                row.kind === 'account' && onAccountClick && 'cursor-pointer hover:bg-muted/50',
                row.kind === 'total' && 'font-medium',
                row.kind === 'grand-total' && 'border-t-2 bg-muted/40 font-semibold',
              )}
            >
              <TableCell
                className={cn(
                  row.kind === 'section' &&
                    'pt-5 font-semibold text-muted-foreground text-xs uppercase tracking-wide',
                )}
                style={row.kind === 'account' ? { paddingLeft: `${row.depth}rem` } : undefined}
              >
                {showCodes && row.code !== null ? (
                  <span className="mr-2 text-muted-foreground tabular-nums">{row.code}</span>
                ) : null}
                {row.label}
              </TableCell>
              <TableCell className="text-right">
                {row.amount === null ? null : (
                  <Money value={row.amount} locale={locale} accounting={accounting} />
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

interface ReportTableProps extends Omit<StatementTableProps, 'rows'> {
  labels?: Partial<StatementLabels>
  registry?: CurrencyRegistry
}

/** `ledger.report.profit_and_loss` as a table. */
export function ProfitAndLossTable({
  report,
  labels,
  registry,
  ...props
}: ReportTableProps & { report: ProfitAndLossLike }) {
  return <StatementTable rows={profitAndLossRows(report, { labels, registry })} {...props} />
}

/** `ledger.report.balance_sheet` as a table. */
export function BalanceSheetTable({
  report,
  labels,
  registry,
  ...props
}: ReportTableProps & { report: BalanceSheetLike }) {
  return <StatementTable rows={balanceSheetRows(report, { labels, registry })} {...props} />
}
