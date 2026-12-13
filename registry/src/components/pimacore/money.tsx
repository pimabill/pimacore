import type { Money as MoneyValue } from '@pimacore/core'
import { formatMoney, type MoneyFormatOptions } from '@pimacore/ui-core'
import type * as React from 'react'
import { cn } from '@/lib/utils'

export interface MoneyProps
  extends MoneyFormatOptions,
    Omit<React.ComponentProps<'span'>, 'children'> {
  value: MoneyValue | null | undefined
  /** Colour negative amounts. */
  tone?: boolean
  /** Shown when there is no value. */
  placeholder?: string
}

/** An exact amount, formatted for the locale, in tabular figures. */
export function Money({
  value,
  tone = false,
  placeholder = '—',
  locale,
  display,
  sign,
  accounting,
  registry,
  className,
  ...props
}: MoneyProps) {
  return (
    <span
      data-slot="money"
      className={cn(
        'whitespace-nowrap tabular-nums',
        tone && value?.isNegative() && 'text-destructive',
        value == null && 'text-muted-foreground',
        className,
      )}
      {...props}
    >
      {value == null
        ? placeholder
        : formatMoney(value, { locale, display, sign, accounting, registry })}
    </span>
  )
}
