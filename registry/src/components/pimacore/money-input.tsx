'use client'

import type { CurrencyRegistry, Money } from '@pimacore/core'
import { type ParseMoneyResult, parseMoney } from '@pimacore/ui-core'
import * as React from 'react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface MoneyInputProps extends Omit<React.ComponentProps<'input'>, 'type' | 'inputMode'> {
  currency: string
  /** How the amount is typed, e.g. `de-DE` for `1.234,50`. */
  locale?: string | undefined
  registry?: CurrencyRegistry | undefined
  /** Called on every change with the amount, or null while it cannot be read. */
  onValueChange?: (value: Money | null, result: ParseMoneyResult) => void
  /** Mark the field invalid from outside, e.g. after a failed submit. */
  invalid?: boolean
  /** Show the parse error under the field once it loses focus. Default true. */
  showError?: boolean
}

/**
 * A text field for an amount: separators follow the locale, the currency is
 * shown beside it, and the value is exact `Money`, never a float.
 */
export function MoneyInput({
  currency,
  locale,
  registry,
  onValueChange,
  invalid = false,
  showError = true,
  className,
  onChange,
  onBlur,
  id,
  ...props
}: MoneyInputProps) {
  const [error, setError] = React.useState<string | null>(null)
  const generated = React.useId()
  const inputId = id ?? generated
  const parse = (text: string) => parseMoney(text, currency, { locale, registry })

  return (
    <div data-slot="money-input" className="grid gap-1">
      <div className="relative">
        <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-muted-foreground text-xs">
          {currency}
        </span>
        <Input
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          aria-invalid={invalid || error !== null}
          aria-describedby={error === null ? undefined : `${inputId}-error`}
          className={cn('pl-12 text-right tabular-nums', className)}
          onChange={(event) => {
            const result = parse(event.target.value)
            if (result.ok || result.reason === 'empty') setError(null)
            onValueChange?.(result.ok ? result.value : null, result)
            onChange?.(event)
          }}
          onBlur={(event) => {
            const result = parse(event.target.value)
            setError(result.ok || result.reason === 'empty' ? null : result.message)
            onBlur?.(event)
          }}
          {...props}
        />
      </div>
      {showError && error !== null ? (
        <p id={`${inputId}-error`} className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
    </div>
  )
}
