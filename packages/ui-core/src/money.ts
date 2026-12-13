import { type CurrencyRegistry, defaultCurrencies, Money } from '@pimacore/core'

export interface MoneyFormatOptions {
  /** BCP 47 locale(s). Defaults to the runtime's. */
  readonly locale?: string | readonly string[] | undefined
  /** How the currency shows. `none` prints the number alone. Default `symbol`. */
  readonly display?: 'symbol' | 'narrowSymbol' | 'code' | 'name' | 'none' | undefined
  /** When a sign shows. Default `auto` (negatives only). */
  readonly sign?: 'auto' | 'always' | 'exceptZero' | 'negative' | 'never' | undefined
  /** Negative amounts in parentheses, as accountants write them. */
  readonly accounting?: boolean | undefined
  /** For currencies beyond ISO 4217. */
  readonly registry?: CurrencyRegistry | undefined
}

type Decimal = `${number}`

/**
 * Format `Money` for display. Exact: the amount reaches `Intl.NumberFormat` as
 * a decimal string, never a float, and always shows the currency's decimals.
 */
export function formatMoney(money: Money, options: MoneyFormatOptions = {}): string {
  const display = options.display ?? 'symbol'
  const base: Intl.NumberFormatOptions = {
    minimumFractionDigits: money.exponent,
    maximumFractionDigits: money.exponent,
    signDisplay: options.sign ?? 'auto',
  }
  const value = money.toDecimalString() as Decimal
  const locales = options.locale as string | string[] | undefined
  if (display !== 'none') {
    try {
      return new Intl.NumberFormat(locales, {
        ...base,
        style: 'currency',
        currency: money.currency,
        currencyDisplay: display,
        currencySign: options.accounting === true ? 'accounting' : 'standard',
      }).format(value)
    } catch (error) {
      // A code Intl refuses (not three letters): fall through to number + symbol.
      if (!(error instanceof RangeError)) throw error
    }
  }
  const negative = money.isNegative()
  const parenthesise = options.accounting === true && negative
  const number = new Intl.NumberFormat(locales, {
    ...base,
    signDisplay: parenthesise ? 'never' : base.signDisplay,
  }).format(value)
  const symbol =
    display === 'none'
      ? ''
      : (((options.registry ?? defaultCurrencies).has(money.currency)
          ? (options.registry ?? defaultCurrencies).get(money.currency).symbol
          : undefined) ?? money.currency)
  const text = symbol === '' ? number : `${number} ${symbol}`
  return parenthesise ? `(${text})` : text
}

/** Format minor units, such as a report total, in a currency. */
export function formatMinor(
  amount: bigint | string,
  currency: string,
  options: MoneyFormatOptions = {},
): string {
  return formatMoney(Money.of(amount, currency, options.registry), options)
}

export type ParseMoneyResult =
  | { readonly ok: true; readonly value: Money }
  | {
      readonly ok: false
      /** `empty`: nothing typed. `invalid`: not a number. `precision`: more decimals than the currency has. */
      readonly reason: 'empty' | 'invalid' | 'precision'
      readonly message: string
    }

export interface ParseMoneyOptions {
  /** Whose group and decimal separators the text uses. Defaults to the runtime's. */
  readonly locale?: string | readonly string[] | undefined
  readonly registry?: CurrencyRegistry | undefined
}

/**
 * Read an amount a person typed, such as `1,234.50`, `1.234,50`, `$ 12` or
 * `(45.00)`, into exact `Money`. Separators follow the locale; currency
 * symbols and spaces are ignored. Never rounds: too many decimals is an error.
 */
export function parseMoney(
  text: string,
  currency: string,
  options: ParseMoneyOptions = {},
): ParseMoneyResult {
  const registry = options.registry ?? defaultCurrencies
  const { group, decimal } = separators(options.locale)
  let value = text.trim()
  if (value === '') return { ok: false, reason: 'empty', message: 'Enter an amount.' }
  let negative = false
  if (/^\(.*\)$/.test(value)) {
    negative = true
    value = value.slice(1, -1)
  }
  value = value.replace(/[\s\u00a0\u202f]/g, '')
  if (/[-\u2212]/.test(value)) {
    negative = true
    value = value.replace(/[-\u2212]/g, '')
  }
  for (const symbol of currencySymbols(currency, options.locale)) {
    value = value.split(symbol).join('')
  }
  value = value.split(group).join('')
  if (decimal !== '.') {
    if (value.includes('.')) {
      return { ok: false, reason: 'invalid', message: `${text.trim()} is not an amount.` }
    }
    value = value.split(decimal).join('.')
  }
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(value)) {
    return { ok: false, reason: 'invalid', message: `${text.trim()} is not an amount.` }
  }
  const normalised = `${negative ? '-' : ''}${value.startsWith('.') ? '0' : ''}${value.replace(/\.$/, '')}`
  const exponent = registry.get(currency).exponent
  const fraction = normalised.split('.')[1] ?? ''
  if (fraction.replace(/0+$/, '').length > exponent) {
    return {
      ok: false,
      reason: 'precision',
      message:
        exponent === 0
          ? `${currency} has no decimal places.`
          : `${currency} has ${exponent} decimal places.`,
    }
  }
  return { ok: true, value: Money.fromDecimal(normalised, currency, registry) }
}

/** The code and every symbol the currency may be written with, longest first. */
function currencySymbols(
  currency: string,
  locale: string | readonly string[] | undefined,
): string[] {
  const symbols = new Set([currency.toUpperCase(), currency.toLowerCase()])
  for (const currencyDisplay of ['symbol', 'narrowSymbol'] as const) {
    try {
      const part = new Intl.NumberFormat(locale as string | string[] | undefined, {
        style: 'currency',
        currency,
        currencyDisplay,
      })
        .formatToParts(1)
        .find((entry) => entry.type === 'currency')
      if (part !== undefined) symbols.add(part.value)
    } catch {
      // Not a currency Intl knows: only its code applies.
    }
  }
  return [...symbols].sort((a, b) => b.length - a.length)
}

function separators(locale: string | readonly string[] | undefined): {
  group: string
  decimal: string
} {
  const parts = new Intl.NumberFormat(locale as string | string[] | undefined).formatToParts(
    12345.6,
  )
  return {
    group: parts.find((part) => part.type === 'group')?.value ?? ',',
    decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
  }
}
