import { describe, expect, it } from 'vitest'
import { Money } from '../src/money'
import { type Infer, s } from '../src/schema-builder'

function failure(run: () => unknown): { code: string; details?: Record<string, unknown> } {
  try {
    run()
  } catch (error) {
    return error as { code: string; details?: Record<string, unknown> }
  }
  throw new Error('expected the parse to fail')
}

describe('schema builder', () => {
  const line = s.object({
    accountId: s.id(),
    amount: s.money({ nonZero: true }),
    memo: s.string({ max: 10, trim: true }).optional(),
  })
  const journal = s.object({
    date: s.date(),
    currency: s.currency(),
    kind: s.enum(['manual', 'system']),
    lines: s.array(line, { min: 2 }),
    metadata: s.record(s.json()).optional(),
  })

  it('parses valid input, normalises and omits absent optionals', () => {
    const parsed = journal.parse({
      date: '2026-01-31',
      currency: 'usd',
      kind: 'manual',
      lines: [
        { accountId: 'a1', amount: Money.of(100n, 'USD'), memo: '  rent  ' },
        { accountId: 'a2', amount: Money.of(-100n, 'USD'), memo: undefined },
      ],
    })
    expect(parsed.currency).toBe('USD')
    expect(parsed.lines[0]?.memo).toBe('rent')
    expect('memo' in (parsed.lines[1] ?? {})).toBe(false)
    expect('metadata' in parsed).toBe(false)
    const typed: Infer<typeof journal>['kind'] = parsed.kind
    expect(typed).toBe('manual')
  })

  it('reports the failing path as INVALID_INPUT', () => {
    const error = failure(() =>
      journal.parse({
        date: '2026-01-31',
        currency: 'USD',
        kind: 'manual',
        lines: [
          { accountId: 'a1', amount: Money.of(1n, 'USD') },
          { accountId: 'a2', amount: Money.of(0n, 'USD') },
        ],
      }),
    )
    expect(error.code).toBe('INVALID_INPUT')
    expect(error.details?.path).toBe('lines[1].amount')
  })

  it('rejects unknown keys so misspelt fields fail loudly', () => {
    const error = failure(() =>
      line.parse({ accountId: 'a', amount: Money.of(1n, 'USD'), memoo: 'x' }),
    )
    expect(error.details?.path).toBe('memoo')
  })

  it('accepts money on the wire and exact decimals', () => {
    const money = s.money().parse({ amount: '-1050', currency: 'usd' })
    expect(money.equals(Money.of(-1050n, 'USD'))).toBe(true)
    expect(s.decimal().parse(' 2.50 ')).toBe('2.50')
    expect(s.decimal({ nonNegative: true }).parse('-0')).toBe('-0')
  })

  it('rejects bad scalars', () => {
    expect(failure(() => s.date().parse('2026-02-30')).code).toBe('INVALID_INPUT')
    expect(failure(() => s.currency().parse('dollars')).code).toBe('INVALID_INPUT')
    expect(failure(() => s.integer({ min: 1 }).parse(0)).code).toBe('INVALID_INPUT')
    expect(failure(() => s.integer().parse(1.5)).code).toBe('INVALID_INPUT')
    expect(failure(() => s.money().parse({ amount: '1.5', currency: 'USD' })).code).toBe(
      'INVALID_INPUT',
    )
    expect(failure(() => s.money().parse({ amount: 1, currency: 'USD' })).code).toBe(
      'INVALID_INPUT',
    )
    expect(failure(() => s.money().parse({ amount: '1', currency: 'USD', x: 1 })).code).toBe(
      'INVALID_INPUT',
    )
    expect(failure(() => s.decimal().parse(1.5)).code).toBe('INVALID_INPUT')
    expect(failure(() => s.decimal().parse('1e3')).code).toBe('INVALID_INPUT')
    expect(failure(() => s.decimal({ positive: true }).parse('0.00')).code).toBe('INVALID_INPUT')
    expect(failure(() => s.decimal({ nonNegative: true }).parse('-1')).code).toBe('INVALID_INPUT')
    expect(failure(() => s.money({ positive: true }).parse(Money.of(-1n, 'USD'))).code).toBe(
      'INVALID_INPUT',
    )
    expect(failure(() => s.enum(['a', 'b']).parse('c')).code).toBe('INVALID_INPUT')
    expect(failure(() => s.json().parse(1n)).code).toBe('INVALID_INPUT')
    expect(failure(() => s.array(s.id(), { min: 1 }).parse([])).code).toBe('INVALID_INPUT')
  })

  it('accepts null only when nullable', () => {
    expect(s.id().nullable().parse(null)).toBeNull()
    expect(failure(() => s.id().parse(null)).code).toBe('INVALID_INPUT')
  })

  it('exports JSON Schema for describe() and generated docs', () => {
    const schema = line.describe('A journal line').toJSONSchema()
    expect(schema).toMatchObject({
      type: 'object',
      description: 'A journal line',
      required: ['accountId', 'amount'],
      additionalProperties: false,
    })
    expect(s.enum(['a', 'b']).toJSONSchema()).toEqual({ type: 'string', enum: ['a', 'b'] })
    expect(s.array(s.id(), { min: 2 }).toJSONSchema()).toMatchObject({ minItems: 2 })
  })
})
