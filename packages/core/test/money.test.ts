import { describe, expect, it } from 'vitest'
import { ErpError } from '../src/errors'
import { CurrencyRegistry, divideRound, Money, sum } from '../src/money'

describe('Money', () => {
  it('stores integer minor units with the currency exponent', () => {
    const money = Money.of(100_00n, 'USD')
    expect(money.amount).toBe(10000n)
    expect(money.exponent).toBe(2)
    expect(money.toDecimalString()).toBe('100.00')
  })

  it('parses decimals exactly', () => {
    expect(Money.fromDecimal('100.50', 'USD').amount).toBe(10050n)
    expect(Money.fromDecimal('-0.01', 'USD').amount).toBe(-1n)
    expect(Money.fromDecimal('1.234', 'KWD').amount).toBe(1234n)
    expect(Money.fromDecimal('1000', 'UGX').amount).toBe(1000n)
  })

  it('rejects fractions a currency cannot represent', () => {
    expect(() => Money.fromDecimal('100.50', 'UGX')).toThrow(ErpError)
    expect(() => Money.fromDecimal('1.001', 'USD')).toThrow(ErpError)
  })

  it('rejects unknown currencies with an actionable code', () => {
    expect(() => Money.of(1n, 'ZZZ')).toThrowError(
      expect.objectContaining({ code: 'CURRENCY_UNKNOWN' }),
    )
  })

  it('adds and subtracts only the same currency', () => {
    expect(Money.of(100n, 'USD').plus(Money.of(50n, 'USD')).amount).toBe(150n)
    expect(() => Money.of(1n, 'USD').plus(Money.of(1n, 'EUR'))).toThrow(ErpError)
  })

  it('rounds explicitly at division', () => {
    expect(Money.of(5n, 'USD').mulDiv(1n, 2n, 'half-even').amount).toBe(2n)
    expect(Money.of(7n, 'USD').mulDiv(1n, 2n, 'half-even').amount).toBe(4n)
    expect(Money.of(5n, 'USD').mulDiv(1n, 2n, 'half-up').amount).toBe(3n)
    expect(divideRound(-5n, 2n, 'ceiling')).toBe(-2n)
    expect(divideRound(-5n, 2n, 'floor')).toBe(-3n)
  })

  it('multiplies by an exact decimal, rounding once', () => {
    expect(Money.of(1999n, 'USD').timesDecimal('3').amount).toBe(5997n)
    expect(Money.of(1999n, 'USD').timesDecimal('2.5').amount).toBe(4998n)
    expect(Money.of(333n, 'USD').timesDecimal('0.333').amount).toBe(111n)
    expect(Money.of(1000n, 'USD').timesDecimal('-1.5').amount).toBe(-1500n)
    expect(Money.of(5n, 'USD').timesDecimal('0.5', 'half-even').amount).toBe(2n)
    expect(() => Money.of(1n, 'USD').timesDecimal('1e3')).toThrow(ErpError)
    expect(() => Money.of(1n, 'USD').timesDecimal('0.1 ')).toThrow(ErpError)
  })

  it('allocates without losing or inventing a minor unit', () => {
    const parts = Money.of(100n, 'USD').allocate([1n, 1n, 1n])
    expect(parts.map((part) => part.amount)).toEqual([34n, 33n, 33n])
    expect(parts.reduce((total, part) => total + part.amount, 0n)).toBe(100n)
  })

  it('allocates negatives symmetrically', () => {
    const parts = Money.of(-100n, 'USD').allocate([1n, 1n, 1n])
    expect(parts.reduce((total, part) => total + part.amount, 0n)).toBe(-100n)
  })

  it('serialises as a string so bigint survives JSON', () => {
    const json = JSON.stringify(Money.of(123456789012345n, 'UGX'))
    expect(json).toBe('{"amount":"123456789012345","currency":"UGX"}')
  })

  it('sums a list', () => {
    const total = sum([Money.of(10n, 'USD'), Money.of(20n, 'USD'), Money.of(30n, 'USD')])
    expect(total.amount).toBe(60n)
  })

  it('knows the Cayman and East Caribbean dollars, with cents', () => {
    expect(Money.fromDecimal('12.50', 'KYD').amount).toBe(1250n)
    expect(Money.fromDecimal('12.50', 'XCD').amount).toBe(1250n)
  })

  it('accepts custom currencies', () => {
    const registry = new CurrencyRegistry([{ code: 'BTC', exponent: 8 }])
    expect(Money.fromDecimal('0.00000001', 'BTC', registry).amount).toBe(1n)
  })
})
