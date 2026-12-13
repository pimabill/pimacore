import type { CurrencyRegistry, Money as MoneyValue } from '@pimacore/core'
import { type AgingReportLike, agingTable } from '@pimacore/ui-core'
import type * as React from 'react'
import { Money } from '@/components/pimacore/money'
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'

/** From not yet due to long overdue. */
const TONES = [
  { bar: 'bg-emerald-500', text: '' },
  { bar: 'bg-amber-300', text: 'text-amber-700 dark:text-amber-300' },
  { bar: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-300' },
  { bar: 'bg-orange-500', text: 'text-orange-700 dark:text-orange-300' },
  { bar: 'bg-red-500', text: 'text-red-700 dark:text-red-400' },
] as const

/** The tone of bucket `index` of `count`, spread over the scale. */
function tone(index: number, count: number) {
  if (index === 0) return TONES[0]
  const step =
    count <= 2 ? TONES.length - 1 : Math.round((index / (count - 1)) * (TONES.length - 1))
  return TONES[Math.max(1, Math.min(TONES.length - 1, step))] ?? TONES[0]
}

/** Each cell's share of the total, in percent, without floating-point money. */
function shares(cells: readonly MoneyValue[], total: MoneyValue): number[] {
  if (total.amount <= 0n) return cells.map(() => 0)
  return cells.map((cell) =>
    cell.amount > 0n ? Number((cell.amount * 10_000n) / total.amount) / 100 : 0,
  )
}

export interface AgingTableProps extends React.ComponentProps<'div'> {
  /** `documents.report.aging`. */
  report: AgingReportLike
  locale?: string | undefined
  registry?: CurrencyRegistry
  partyLabel?: React.ReactNode
  totalLabel?: React.ReactNode
  unknownPartyLabel?: React.ReactNode
  /** A bar under each party showing how its balance splits by age. Default true. */
  showDistribution?: boolean
  /** Called with a party's id when its row is clicked, e.g. to open a statement. */
  onPartyClick?: (partyId: string) => void
}

/** Receivables or payables by party and how long they are overdue. */
export function AgingTable({
  report,
  locale,
  registry,
  partyLabel = 'Party',
  totalLabel = 'Total',
  unknownPartyLabel = 'Unknown party',
  showDistribution = true,
  onPartyClick,
  className,
  ...props
}: AgingTableProps) {
  const table = agingTable(report, registry ? { registry } : {})
  const count = table.columns.length
  return (
    <div data-slot="aging-table" className={cn('w-full', className)} {...props}>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>{partyLabel}</TableHead>
            {table.columns.map((column, index) => (
              <TableHead key={column.key} className="text-right">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={cn('size-2 rounded-full', tone(index, count).bar)}
                  />
                  {column.label}
                </span>
              </TableHead>
            ))}
            <TableHead className="text-right">{totalLabel}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {table.rows.map((row) => (
            <TableRow
              key={row.key}
              onClick={onPartyClick ? () => onPartyClick(row.partyId) : undefined}
              className={onPartyClick ? 'cursor-pointer' : undefined}
            >
              <TableCell className="min-w-44">
                <div className="font-medium">
                  {row.partyName ?? (
                    <span className="text-muted-foreground">{unknownPartyLabel}</span>
                  )}
                  {table.totals.length > 1 ? (
                    <span className="ml-2 font-normal text-muted-foreground text-xs">
                      {row.currency}
                    </span>
                  ) : null}
                </div>
                {showDistribution ? (
                  <div
                    className="mt-1.5 flex h-1.5 w-full max-w-40 overflow-hidden rounded-full bg-muted"
                    role="img"
                    aria-label={table.columns
                      .map(
                        (column, index) =>
                          `${column.label} ${shares(row.cells, row.total)[index] ?? 0}%`,
                      )
                      .join(', ')}
                  >
                    {shares(row.cells, row.total).map((share, index) =>
                      share > 0 ? (
                        <span
                          key={table.columns[index]?.key ?? index}
                          className={tone(index, count).bar}
                          style={{ width: `${share}%` }}
                        />
                      ) : null,
                    )}
                  </div>
                ) : null}
              </TableCell>
              {row.cells.map((cell, index) => (
                <TableCell
                  key={table.columns[index]?.key ?? index}
                  className={cn(
                    'text-right',
                    cell.isZero() ? 'text-muted-foreground/50' : tone(index, count).text,
                  )}
                >
                  {cell.isZero() ? '—' : <Money value={cell} locale={locale} />}
                </TableCell>
              ))}
              <TableCell className="text-right font-semibold">
                <Money value={row.total} locale={locale} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
        {table.totals.length > 0 ? (
          <TableFooter>
            {table.totals.map((total) => (
              <TableRow key={total.key}>
                <TableCell className="font-semibold">
                  {totalLabel}
                  {table.totals.length > 1 ? ` ${total.currency}` : null}
                </TableCell>
                {total.cells.map((cell, index) => (
                  <TableCell
                    key={table.columns[index]?.key ?? index}
                    className={cn('text-right', cell.isZero() && 'text-muted-foreground/50')}
                  >
                    {cell.isZero() ? '—' : <Money value={cell} locale={locale} />}
                  </TableCell>
                ))}
                <TableCell className="text-right font-semibold">
                  <Money value={total.total} locale={locale} />
                </TableCell>
              </TableRow>
            ))}
          </TableFooter>
        ) : null}
      </Table>
    </div>
  )
}
