import { invalidInput } from './errors'

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/

/** Series and code identifiers used for numbering: letters, digits, `_` and `-`. */
export const SERIES_PATTERN = /^[A-Za-z0-9_-]+$/

/**
 * Assert a calendar date in `YYYY-MM-DD` form that actually exists
 * (`2026-02-30` is rejected). `field` names the input in the error.
 */
export function assertIsoDate(value: string, field: string): void {
  const parsed = DATE_PATTERN.test(value) ? new Date(`${value}T00:00:00Z`) : null
  if (
    parsed === null ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw invalidInput(
      `${field} must be a valid YYYY-MM-DD date, received ${JSON.stringify(value)}.`,
      { [field]: value },
    )
  }
}

/** Trim and upper-case a currency code, asserting the three-letter ISO 4217 shape. */
export function normaliseCurrencyCode(value: string): string {
  const code = value.trim().toUpperCase()
  if (!CURRENCY_PATTERN.test(code)) {
    throw invalidInput(
      `Currency must be a three-letter ISO code, received ${JSON.stringify(value)}.`,
      { currency: value },
    )
  }
  return code
}
