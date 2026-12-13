import { ErpError, knownErrorCodes } from './errors'
import { Money } from './money'
import { assertIsoDate, normaliseCurrencyCode } from './validate'

/**
 * A small, zero-dependency input schema builder for commands and queries.
 * `parse` validates and normalises, throwing `INVALID_INPUT` with the
 * failing path; `toJSONSchema` feeds `describe()`, generated docs and API
 * surfaces. Deliberately not a general-purpose validation library: it
 * covers what the kernel's inputs need, and nothing a pack could not add.
 */

/** A JSON Schema fragment (draft 2020-12 vocabulary). */
export type JsonSchema = Readonly<Record<string, unknown>>

export interface Schema<T> {
  /** Validate and normalise `value`. `path` names it in errors (`lines[0].amount`). */
  parse(value: unknown, path?: string): T
  toJSONSchema(): JsonSchema
  /** Accept `undefined` (an absent object key). */
  optional(): Schema<T | undefined>
  /** Accept `null`. */
  nullable(): Schema<T | null>
  /** Attach a human description, carried into the JSON Schema. */
  describe(description: string): Schema<T>
}

export type Infer<S> = S extends Schema<infer T> ? T : never

function fail(path: string, message: string, received?: unknown): never {
  const where = path === '' ? 'input' : path
  throw new ErpError({
    code: knownErrorCodes.INVALID_INPUT,
    message: `${where} ${message}.`,
    fix: `Correct ${where} and retry.`,
    details: {
      path: where,
      ...(received === undefined ? {} : { received: describeValue(received) }),
    },
  })
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'string')
    return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value)
  if (typeof value === 'object') return Array.isArray(value) ? 'array' : 'object'
  return String(value)
}

function make<T>(parse: (value: unknown, path: string) => T, json: () => JsonSchema): Schema<T> {
  const schema: Schema<T> = {
    parse: (value, path = '') => parse(value, path),
    toJSONSchema: json,
    optional: () =>
      make<T | undefined>(
        (value, path) => (value === undefined ? undefined : parse(value, path)),
        json,
      ),
    nullable: () =>
      make<T | null>(
        (value, path) => (value === null ? null : parse(value, path)),
        () => ({ anyOf: [json(), { type: 'null' }] }),
      ),
    describe: (description) => make(parse, () => ({ ...json(), description })),
  }
  return schema
}

/** A schema is optional when it accepts `undefined`, so objects may omit the key. */
function isOptional(schema: Schema<unknown>): boolean {
  try {
    schema.parse(undefined, '')
    return true
  } catch {
    return false
  }
}

export interface StringOptions {
  readonly min?: number
  readonly max?: number
  readonly pattern?: RegExp
  /** Trim surrounding whitespace before checking (default true). */
  readonly trim?: boolean
  readonly upperCase?: boolean
}

type Shape = Readonly<Record<string, Schema<unknown>>>

type OptionalKeys<S extends Shape> = {
  [K in keyof S]: undefined extends Infer<S[K]> ? K : never
}[keyof S]

type Simplify<T> = { [K in keyof T]: T[K] } & {}

export type ObjectOf<S extends Shape> = Simplify<
  { readonly [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } & {
    readonly [K in OptionalKeys<S>]?: Exclude<Infer<S[K]>, undefined>
  }
>

const DECIMAL = /^-?\d+(\.\d+)?$/
const MINOR_UNITS = /^-?\d+$/

function toMoney(value: unknown, path: string): Money {
  if (value instanceof Money) return value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'must be a Money value or { amount, currency }', value)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'amount' && key !== 'currency') fail(pathOf(path, key), 'is not a known field')
  }
  const { amount, currency } = record
  if (typeof amount !== 'string' || !MINOR_UNITS.test(amount)) {
    fail(pathOf(path, 'amount'), 'must be signed minor units as a string', amount)
  }
  if (typeof currency !== 'string') fail(pathOf(path, 'currency'), 'must be a currency code')
  try {
    return Money.of(BigInt(amount), normaliseCurrencyCode(currency))
  } catch (error) {
    if (error instanceof ErpError) throw error
    fail(path, 'must be a valid amount and currency', value)
  }
}

const pathOf = (base: string, key: string | number): string =>
  typeof key === 'number' ? `${base}[${key}]` : base === '' ? key : `${base}.${key}`

export const s = {
  string(options: StringOptions = {}): Schema<string> {
    const { min = 0, max, pattern, trim = true, upperCase = false } = options
    return make(
      (value, path) => {
        if (typeof value !== 'string') fail(path, 'must be a string', value)
        let out = trim ? value.trim() : value
        if (upperCase) out = out.toUpperCase()
        if (out.length < min) {
          fail(path, min === 1 ? 'must not be empty' : `must be at least ${min} characters`, value)
        }
        if (max !== undefined && out.length > max) fail(path, `must be at most ${max} characters`)
        if (pattern !== undefined && !pattern.test(out)) {
          fail(path, `must match ${pattern.source}`, value)
        }
        return out
      },
      () => ({
        type: 'string',
        ...(min > 0 ? { minLength: min } : {}),
        ...(max === undefined ? {} : { maxLength: max }),
        ...(pattern === undefined ? {} : { pattern: pattern.source }),
      }),
    )
  },

  /** A non-empty identifier (ULID or host id). */
  id(): Schema<string> {
    return s.string({ min: 1, max: 191 })
  },

  integer(options: { readonly min?: number; readonly max?: number } = {}): Schema<number> {
    const { min, max } = options
    return make(
      (value, path) => {
        if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
          fail(path, 'must be a safe integer', value)
        }
        if (min !== undefined && value < min) fail(path, `must be at least ${min}`, value)
        if (max !== undefined && value > max) fail(path, `must be at most ${max}`, value)
        return value
      },
      () => ({
        type: 'integer',
        ...(min === undefined ? {} : { minimum: min }),
        ...(max === undefined ? {} : { maximum: max }),
      }),
    )
  },

  boolean(): Schema<boolean> {
    return make(
      (value, path) => {
        if (typeof value !== 'boolean') fail(path, 'must be a boolean', value)
        return value
      },
      () => ({ type: 'boolean' }),
    )
  },

  /** A calendar date, `YYYY-MM-DD`. */
  date(): Schema<string> {
    return make(
      (value, path) => {
        if (typeof value !== 'string') fail(path, 'must be a YYYY-MM-DD date string', value)
        try {
          assertIsoDate(value, path === '' ? 'date' : path)
        } catch {
          fail(path, 'must be a valid YYYY-MM-DD date', value)
        }
        return value
      },
      () => ({ type: 'string', format: 'date' }),
    )
  },

  /** An ISO 4217 code, normalised to upper case. */
  currency(): Schema<string> {
    return make(
      (value, path) => {
        if (typeof value !== 'string') fail(path, 'must be a currency code', value)
        try {
          return normaliseCurrencyCode(value)
        } catch {
          fail(path, 'must be a three-letter ISO currency code', value)
        }
      },
      () => ({ type: 'string', pattern: '^[A-Za-z]{3}$' }),
    )
  },

  /**
   * An exact decimal string such as `"2"`, `"0.5"` or `"-1.25"`, for
   * quantities and rates. Never a JavaScript number, so nothing is rounded
   * on the way in.
   */
  decimal(
    options: { readonly positive?: boolean; readonly nonNegative?: boolean } = {},
  ): Schema<string> {
    return make(
      (value, path) => {
        if (typeof value !== 'string') fail(path, 'must be a decimal string', value)
        const out = value.trim()
        if (!DECIMAL.test(out)) fail(path, 'must be an exact decimal string', value)
        const negative = out.startsWith('-')
        const zero = !/[1-9]/.test(out)
        if (options.positive === true && (negative || zero)) {
          fail(path, 'must be greater than zero', value)
        }
        if (options.nonNegative === true && negative && !zero) {
          fail(path, 'must not be negative', value)
        }
        return out
      },
      () => ({ type: 'string', pattern: DECIMAL.source }),
    )
  },

  /**
   * A `Money` value. Accepts a `Money` instance, or the wire form
   * `{ amount: "<signed minor units>", currency }` that the JSON Schema
   * describes, so the same schema serves typed callers and HTTP or agent input.
   */
  money(options: { readonly positive?: boolean; readonly nonZero?: boolean } = {}): Schema<Money> {
    return make(
      (input, path) => {
        const value = toMoney(input, path)
        if (options.positive === true && !value.isPositive()) {
          fail(path, 'must be a positive amount', value.toString())
        }
        if (options.nonZero === true && value.isZero()) fail(path, 'must not be zero')
        return value
      },
      () => ({
        type: 'object',
        properties: {
          amount: { type: 'string', pattern: '^-?\\d+$', description: 'Signed minor units' },
          currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        },
        required: ['amount', 'currency'],
        additionalProperties: false,
      }),
    )
  },

  enum<const V extends readonly [string, ...string[]]>(values: V): Schema<V[number]> {
    const allowed = new Set<string>(values)
    return make(
      (value, path) => {
        if (typeof value !== 'string' || !allowed.has(value)) {
          fail(path, `must be one of ${values.join(', ')}`, value)
        }
        return value as V[number]
      },
      () => ({ type: 'string', enum: [...values] }),
    )
  },

  array<T>(
    item: Schema<T>,
    options: { readonly min?: number; readonly max?: number } = {},
  ): Schema<readonly T[]> {
    const { min = 0, max } = options
    return make(
      (value, path) => {
        if (!Array.isArray(value)) fail(path, 'must be an array', value)
        if (value.length < min) {
          fail(path, min === 1 ? 'must not be empty' : `must have at least ${min} items`)
        }
        if (max !== undefined && value.length > max) fail(path, `must have at most ${max} items`)
        return value.map((entry, index) => item.parse(entry, pathOf(path, index)))
      },
      () => ({
        type: 'array',
        items: item.toJSONSchema(),
        ...(min > 0 ? { minItems: min } : {}),
        ...(max === undefined ? {} : { maxItems: max }),
      }),
    )
  },

  /**
   * A strict object: unknown keys are rejected, because a misspelt key in a
   * financial request must fail loudly rather than be ignored. Optional keys
   * that are absent or `undefined` are omitted from the output.
   */
  object<const S extends Shape>(shape: S): Schema<ObjectOf<S>> {
    const keys = Object.keys(shape)
    const optional = new Set(keys.filter((key) => isOptional(shape[key] as Schema<unknown>)))
    return make(
      (value, path) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          fail(path, 'must be an object', value)
        }
        const record = value as Record<string, unknown>
        for (const key of Object.keys(record)) {
          if (!(key in shape) && record[key] !== undefined)
            fail(pathOf(path, key), 'is not a known field')
        }
        const out: Record<string, unknown> = {}
        for (const key of keys) {
          const parsed = (shape[key] as Schema<unknown>).parse(record[key], pathOf(path, key))
          if (parsed !== undefined) out[key] = parsed
        }
        return out as ObjectOf<S>
      },
      () => ({
        type: 'object',
        properties: Object.fromEntries(
          keys.map((key) => [key, (shape[key] as Schema<unknown>).toJSONSchema()]),
        ),
        required: keys.filter((key) => !optional.has(key)),
        additionalProperties: false,
      }),
    )
  },

  /** A string-keyed record of JSON-serialisable values (host extension data). */
  record<T>(value: Schema<T>): Schema<Readonly<Record<string, T>>> {
    return make(
      (input, path) => {
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          fail(path, 'must be an object', input)
        }
        const out: Record<string, T> = {}
        for (const [key, entry] of Object.entries(input as Record<string, unknown>)) {
          out[key] = value.parse(entry, pathOf(path, key))
        }
        return out
      },
      () => ({ type: 'object', additionalProperties: value.toJSONSchema() }),
    )
  },

  /**
   * A schema for a shape the builder does not cover. `parse` validates and
   * returns the value, or throws through `invalid(message)`, which names the
   * failing path. `jsonSchema` is what `describe()` publishes for it.
   */
  custom<T>(
    jsonSchema: JsonSchema,
    parse: (value: unknown, invalid: (message: string) => never) => T,
  ): Schema<T> {
    return make(
      (value, path) => parse(value, (message) => fail(path, message, value)),
      () => jsonSchema,
    )
  },

  /** Any JSON-serialisable value. Rejects functions, symbols, bigints and cycles. */
  json(): Schema<unknown> {
    return make(
      (value, path) => {
        try {
          if (JSON.stringify(value) === undefined) fail(path, 'must be JSON-serialisable', value)
        } catch (error) {
          if (error instanceof ErpError) throw error
          fail(path, 'must be JSON-serialisable')
        }
        return value
      },
      () => ({}),
    )
  },
} as const
