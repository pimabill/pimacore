import { type CurrencyRegistry, Money } from '@pimacore/core'

/**
 * An operation result as the client returns it. Money arrives as `Money`;
 * bigints and dates, which JSON cannot carry, arrive as strings.
 */
export type Wire<T> = T extends Money
  ? Money
  : T extends bigint
    ? string
    : T extends Date
      ? string
      : T extends readonly (infer E)[]
        ? readonly Wire<E>[]
        : T extends object
          ? { readonly [K in keyof T]: Wire<T[K]> }
          : T

/** JSON for a request body: bigints as decimal strings, Money through its `toJSON`. */
export function encode(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === 'bigint' ? entry.toString() : entry,
  )
}

const INTEGER = /^-?\d+$/

function isMoneyJson(value: object): value is { amount: string; currency: string } {
  const keys = Object.keys(value)
  if (keys.length !== 2) return false
  const candidate = value as { amount?: unknown; currency?: unknown }
  return (
    typeof candidate.amount === 'string' &&
    INTEGER.test(candidate.amount) &&
    typeof candidate.currency === 'string'
  )
}

/**
 * Turn every `{ amount, currency }` object (the wire form of `Money`) back
 * into `Money`, everywhere in a parsed response. A currency the registry
 * does not know throws `CURRENCY_UNKNOWN`: register it on the client.
 */
export function revive(value: unknown, currencies: CurrencyRegistry | undefined): unknown {
  if (Array.isArray(value)) return value.map((entry) => revive(entry, currencies))
  if (value === null || typeof value !== 'object') return value
  if (isMoneyJson(value)) return Money.of(BigInt(value.amount), value.currency, currencies)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) out[key] = revive(entry, currencies)
  return out
}
