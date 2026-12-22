import { ErpError, invalidInput, knownErrorCodes } from './errors'

export type CurrencyCode = string

export interface Currency {
  readonly code: CurrencyCode
  readonly exponent: number
  readonly symbol?: string
}

const ZERO_DECIMAL = 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'.split(
  ' ',
)
const THREE_DECIMAL = 'BHD IQD JOD KWD LYD OMR TND'.split(' ')
const FOUR_DECIMAL = ['CLF', 'UYW']
const TWO_DECIMAL =
  'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CNY COP CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD UYU UZS VES WST XCD YER ZAR ZMW ZWL'.split(
    ' ',
  )

export class CurrencyRegistry {
  readonly #currencies = new Map<CurrencyCode, Currency>()

  constructor(extra: Iterable<Currency> = []) {
    for (const code of ZERO_DECIMAL) this.#currencies.set(code, { code, exponent: 0 })
    for (const code of TWO_DECIMAL) this.#currencies.set(code, { code, exponent: 2 })
    for (const code of THREE_DECIMAL) this.#currencies.set(code, { code, exponent: 3 })
    for (const code of FOUR_DECIMAL) this.#currencies.set(code, { code, exponent: 4 })
    for (const currency of extra) this.register(currency)
  }

  get(code: CurrencyCode): Currency {
    const currency = this.#currencies.get(code.toUpperCase())
    if (currency === undefined) {
      throw new ErpError({
        code: knownErrorCodes.CURRENCY_UNKNOWN,
        message: `Unknown currency ${code}.`,
        fix: 'Register the currency with its ISO 4217 exponent before using it.',
        details: { currency: code },
      })
    }
    return currency
  }

  has(code: CurrencyCode): boolean {
    return this.#currencies.has(code.toUpperCase())
  }

  register(currency: Currency): this {
    if (!Number.isInteger(currency.exponent) || currency.exponent < 0 || currency.exponent > 18) {
      throw invalidInput(`Currency ${currency.code} has an invalid exponent: ${currency.exponent}`)
    }
    this.#currencies.set(currency.code.toUpperCase(), {
      ...currency,
      code: currency.code.toUpperCase(),
    })
    return this
  }

  codes(): CurrencyCode[] {
    return [...this.#currencies.keys()].sort()
  }
}

export const defaultCurrencies = new CurrencyRegistry()

export type RoundingMode =
  | 'half-up'
  | 'half-even'
  | 'half-down'
  | 'up'
  | 'down'
  | 'ceiling'
  | 'floor'

/**
 * Money is an integer count of minor units plus its currency. There is no
 * float constructor, because floats are how ledgers grow phantom pennies.
 */
export class Money {
  readonly amount: bigint
  readonly currency: CurrencyCode
  readonly exponent: number

  private constructor(amount: bigint, currency: CurrencyCode, exponent: number) {
    this.amount = amount
    this.currency = currency
    this.exponent = exponent
    Object.freeze(this)
  }

  /** From integer minor units. `1_000_00n` in USD is one thousand dollars. */
  static of(
    amount: bigint | number | string,
    currency: CurrencyCode,
    registry: CurrencyRegistry = defaultCurrencies,
  ): Money {
    const { exponent } = registry.get(currency)
    let value: bigint
    if (typeof amount === 'bigint') {
      value = amount
    } else if (typeof amount === 'number') {
      if (!Number.isSafeInteger(amount)) {
        throw invalidInput(`Money.of accepts safe integers only, received ${amount}.`)
      }
      value = BigInt(amount)
    } else {
      if (!/^-?\d+$/.test(amount)) {
        throw invalidInput(`Money.of accepts integer strings only, received ${amount}.`)
      }
      value = BigInt(amount)
    }
    return new Money(value, currency.toUpperCase(), exponent)
  }

  static zero(currency: CurrencyCode, registry: CurrencyRegistry = defaultCurrencies): Money {
    return Money.of(0n, currency, registry)
  }

  /** `Money.fromDecimal('100.50', 'USD')` is 10050 minor units. */
  static fromDecimal(
    value: string,
    currency: CurrencyCode,
    registry: CurrencyRegistry = defaultCurrencies,
  ): Money {
    const { exponent } = registry.get(currency)
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim())
    if (match === null) {
      throw invalidInput(`Not a decimal amount: ${JSON.stringify(value)}`)
    }
    const sign = match[1] === '-' ? -1n : 1n
    const whole = match[2] ?? '0'
    const fraction = match[3] ?? ''
    if (fraction.length > exponent && /[^0]/.test(fraction.slice(exponent))) {
      throw invalidInput(
        `${currency} has ${exponent} decimal places; ${value} has ${fraction.length}.`,
      )
    }
    const padded = fraction.slice(0, exponent).padEnd(exponent, '0')
    return new Money(sign * BigInt(whole + padded), currency.toUpperCase(), exponent)
  }

  #assertSame(other: Money): void {
    if (this.currency !== other.currency) {
      throw invalidInput(`Cannot combine ${this.currency} with ${other.currency}.`)
    }
  }

  plus(other: Money): Money {
    this.#assertSame(other)
    return new Money(this.amount + other.amount, this.currency, this.exponent)
  }

  minus(other: Money): Money {
    this.#assertSame(other)
    return new Money(this.amount - other.amount, this.currency, this.exponent)
  }

  times(factor: bigint): Money {
    return new Money(this.amount * factor, this.currency, this.exponent)
  }

  /** Multiply by a ratio, rounding once at the end. Tax and FX live here. */
  mulDiv(numerator: bigint, denominator: bigint, mode: RoundingMode = 'half-up'): Money {
    return new Money(
      divideRound(this.amount * numerator, denominator, mode),
      this.currency,
      this.exponent,
    )
  }

  /**
   * Multiply by an exact decimal, such as a quantity of `'2.5'`, rounding once
   * to minor units. `Money.of(1999n, 'USD').timesDecimal('3')` is 59.97.
   */
  timesDecimal(factor: string, mode: RoundingMode = 'half-up'): Money {
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(factor)
    if (match === null) {
      throw invalidInput(`Not an exact decimal: ${JSON.stringify(factor)}`)
    }
    const fraction = match[3] ?? ''
    const numerator = BigInt(`${match[1] ?? ''}${match[2] ?? '0'}${fraction}`)
    return this.mulDiv(numerator, 10n ** BigInt(fraction.length), mode)
  }

  negate(): Money {
    return new Money(-this.amount, this.currency, this.exponent)
  }

  abs(): Money {
    return this.amount < 0n ? this.negate() : this
  }

  isZero(): boolean {
    return this.amount === 0n
  }

  isNegative(): boolean {
    return this.amount < 0n
  }

  isPositive(): boolean {
    return this.amount > 0n
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.amount === other.amount
  }

  compare(other: Money): -1 | 0 | 1 {
    this.#assertSame(other)
    if (this.amount === other.amount) return 0
    return this.amount < other.amount ? -1 : 1
  }

  /**
   * Split without losing a minor unit. The remainder goes to the largest
   * fractional shares, ties to the earliest weight. `allocate([1n, 1n, 1n])`
   * on 100 cents returns 34, 33, 33.
   */
  allocate(weights: readonly (bigint | number)[]): Money[] {
    if (weights.length === 0) throw invalidInput('allocate needs at least one weight.')
    const normalised: bigint[] = []
    let totalWeight = 0n
    for (const weight of weights) {
      const value = typeof weight === 'bigint' ? weight : BigInt(weight)
      if (value < 0n) throw invalidInput('allocate weights must be non-negative.')
      normalised.push(value)
      totalWeight += value
    }
    if (totalWeight === 0n) throw invalidInput('allocate weights must not all be zero.')

    const negative = this.amount < 0n
    const absolute = negative ? -this.amount : this.amount
    const shares: bigint[] = []
    const remainders: { index: number; remainder: bigint }[] = []
    let assigned = 0n

    for (const [index, weight] of normalised.entries()) {
      const product = absolute * weight
      const share = product / totalWeight
      shares.push(share)
      assigned += share
      remainders.push({ index, remainder: product % totalWeight })
    }

    let leftover = absolute - assigned
    remainders.sort((a, b) => {
      if (a.remainder === b.remainder) return a.index - b.index
      return a.remainder > b.remainder ? -1 : 1
    })

    let cursor = 0
    while (leftover > 0n) {
      const entry = remainders[cursor % remainders.length]
      if (entry === undefined) break
      shares[entry.index] = (shares[entry.index] ?? 0n) + 1n
      leftover -= 1n
      cursor += 1
    }

    const sign = negative ? -1n : 1n
    return shares.map((share) => new Money(sign * share, this.currency, this.exponent))
  }

  allocateEvenly(count: number): Money[] {
    if (!Number.isInteger(count) || count <= 0) {
      throw invalidInput(`allocateEvenly needs a positive integer, received ${count}.`)
    }
    return this.allocate(Array.from({ length: count }, () => 1n))
  }

  toDecimalString(): string {
    const negative = this.amount < 0n
    const absolute = negative ? -this.amount : this.amount
    const sign = negative ? '-' : ''
    if (this.exponent === 0) return `${sign}${absolute}`
    const divisor = 10n ** BigInt(this.exponent)
    const whole = absolute / divisor
    const fraction = (absolute % divisor).toString().padStart(this.exponent, '0')
    return `${sign}${whole}.${fraction}`
  }

  toString(): string {
    return this.toDecimalString()
  }

  /** Money on the wire is a string: bigint does not survive JSON.stringify. */
  toJSON(): { amount: string; currency: CurrencyCode } {
    return { amount: this.amount.toString(), currency: this.currency }
  }
}

/** Divide integers with an explicit rounding mode. Never use `Number` here. */
export function divideRound(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) throw invalidInput('Cannot divide by zero.')
  const negative = numerator < 0n !== denominator < 0n
  const n = numerator < 0n ? -numerator : numerator
  const d = denominator < 0n ? -denominator : denominator
  const quotient = n / d
  const remainder = n % d
  const sign = negative ? -1n : 1n

  switch (mode) {
    case 'down':
      return sign * quotient
    case 'up':
      return sign * (remainder === 0n ? quotient : quotient + 1n)
    case 'floor':
      return negative ? -(remainder === 0n ? quotient : quotient + 1n) : quotient
    case 'ceiling':
      return negative ? -quotient : remainder === 0n ? quotient : quotient + 1n
    case 'half-up':
      return sign * (remainder * 2n >= d ? quotient + 1n : quotient)
    case 'half-down':
      return sign * (remainder * 2n > d ? quotient + 1n : quotient)
    case 'half-even': {
      const twice = remainder * 2n
      if (twice > d) return sign * (quotient + 1n)
      if (twice < d) return sign * quotient
      return sign * (quotient % 2n === 0n ? quotient : quotient + 1n)
    }
  }
}

export function sum(amounts: readonly Money[]): Money {
  const first = amounts[0]
  if (first === undefined) throw invalidInput('sum needs at least one amount.')
  return amounts.reduce((total, amount) => total.plus(amount), first.minus(first))
}
