import { CurrencyRegistry, Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { addDays, formatDate, formatMinor, formatMoney, parseMoney, today } from '../src/index'

const usd = (minor: bigint) => Money.of(minor, 'USD')

describe('formatMoney', () => {
  it('formats exactly, with the currency’s decimals, in any locale', () => {
    expect(formatMoney(usd(123456789n), { locale: 'en-US' })).toBe('$1,234,567.89')
    expect(formatMoney(Money.of(75000n, 'UGX'), { locale: 'en-UG' })).toBe('USh\u00a075,000')
    expect(formatMoney(Money.of(1050n, 'EUR'), { locale: 'de-DE' })).toBe('10,50\u00a0€')
    expect(formatMoney(usd(100n), { locale: 'en-US', display: 'code' })).toBe('USD\u00a01.00')
    expect(formatMoney(usd(100n), { locale: 'en-US', display: 'none' })).toBe('1.00')
  })

  it('never loses precision on amounts beyond a double', () => {
    expect(formatMoney(usd(9_007_199_254_740_993_01n), { locale: 'en-US' })).toBe(
      '$9,007,199,254,740,993.01',
    )
  })

  it('writes negatives as accountants do on request', () => {
    expect(formatMoney(usd(-1234n), { locale: 'en-US' })).toBe('-$12.34')
    expect(formatMoney(usd(-1234n), { locale: 'en-US', accounting: true })).toBe('($12.34)')
    expect(formatMoney(usd(1234n), { locale: 'en-US', sign: 'always' })).toBe('+$12.34')
  })

  it('formats currencies Intl does not know with their registered symbol', () => {
    const registry = new CurrencyRegistry([{ code: 'POINTS', exponent: 0, symbol: 'pts' }])
    const points = Money.of(1500n, 'POINTS', registry)
    expect(formatMoney(points, { locale: 'en-US', registry })).toBe('1,500 pts')
    expect(formatMoney(points.negate(), { locale: 'en-US', registry, accounting: true })).toBe(
      '(1,500 pts)',
    )
    expect(formatMinor('-25', 'POINTS', { locale: 'en-US', registry })).toBe('-25 pts')
  })
})

describe('parseMoney', () => {
  const amount = (text: string, currency = 'USD', locale = 'en-US') => {
    const result = parseMoney(text, currency, { locale })
    return result.ok ? result.value.amount : result.reason
  }

  it('reads what people type, in their locale', () => {
    expect(amount('1,234.50')).toBe(123450n)
    expect(amount('$ 12')).toBe(1200n)
    expect(amount('.5')).toBe(50n)
    expect(amount('7.')).toBe(700n)
    expect(amount('-3.25')).toBe(-325n)
    expect(amount('(45.00)')).toBe(-4500n)
    expect(amount('1.234,50', 'EUR', 'de-DE')).toBe(123450n)
    expect(amount('1\u202f234,5', 'EUR', 'fr-FR')).toBe(123450n)
    expect(amount('75,000', 'UGX', 'en-UG')).toBe(75000n)
  })

  it('refuses rather than rounds', () => {
    expect(amount('')).toBe('empty')
    expect(amount('abc')).toBe('invalid')
    expect(amount('1.2.3')).toBe('invalid')
    expect(amount('1x')).toBe('invalid')
    expect(amount('12 EUR')).toBe('invalid')
    expect(amount('12 usd')).toBe(1200n)
    expect(amount('€ 12,50', 'EUR', 'de-DE')).toBe(1250n)
    expect(amount('USh 5,000', 'UGX', 'en-UG')).toBe(5000n)
    expect(amount('1.005')).toBe('precision')
    expect(amount('1.50', 'UGX', 'en-UG')).toBe('precision')
    expect(amount('1.000')).toBe(100n)
  })
})

describe('dates', () => {
  it('formats a calendar date as the same day in every time zone', () => {
    expect(formatDate('2026-01-01', { locale: 'en-US' })).toBe('Jan 1, 2026')
    expect(formatDate('2026-06-15', { locale: 'en-GB', style: 'long' })).toBe('15 June 2026')
    expect(() => formatDate('2026-6-15')).toThrow(RangeError)
  })

  it('adds days across months and leap years', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2026-12-31', 30)).toBe('2027-01-30')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(today('UTC')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
