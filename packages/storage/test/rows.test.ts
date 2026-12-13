import { describe, expect, it } from 'vitest'
import { toBigIntValue } from '../src/index'

/** A decimal object as Prisma returns for SUM() and numeric columns (Decimal.js). */
class DecimalLike {
  constructor(private readonly text: string) {}
  toString(): string {
    return this.text
  }
  toFixed(): string {
    return this.text
  }
}

describe('toBigIntValue', () => {
  it('reads integers from every driver shape', () => {
    expect(toBigIntValue(42n)).toBe(42n)
    expect(toBigIntValue(42)).toBe(42n)
    expect(toBigIntValue('-42')).toBe(-42n)
  })

  it('reads integral decimal objects returned by Prisma for aggregates', () => {
    expect(toBigIntValue(new DecimalLike('0'))).toBe(0n)
    expect(toBigIntValue(new DecimalLike('-1500000'))).toBe(-1_500_000n)
  })

  it('refuses fractions, unsafe numbers and other objects', () => {
    expect(() => toBigIntValue(new DecimalLike('1.5'))).toThrow()
    expect(() => toBigIntValue(2 ** 60)).toThrow()
    expect(() => toBigIntValue({})).toThrow()
    expect(() => toBigIntValue(null)).toThrow()
  })
})
