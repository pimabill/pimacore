import { describe, expect, it } from 'vitest'
import { parseVector } from '../src/vectors'

describe('vectors', () => {
  it('parses a valid vector', () => {
    const vector = parseVector(
      JSON.stringify({
        name: 'simple',
        currency: 'UGX',
        steps: [
          {
            op: 'post',
            key: 'k1',
            lines: [
              { account: '1100', debit: 100000 },
              { account: '4000', credit: 100000 },
            ],
          },
        ],
      }),
    )
    expect(vector.name).toBe('simple')
    expect(vector.steps).toHaveLength(1)
  })

  it('reports invalid JSON with a fix', () => {
    expect(() => parseVector('{oops')).toThrowError(
      expect.objectContaining({
        code: 'INVALID_INPUT',
        fix: expect.stringContaining('trailing comma'),
      }),
    )
  })

  it('requires a three-letter currency', () => {
    expect(() =>
      parseVector(JSON.stringify({ name: 'x', currency: 'usd', steps: [{ op: 'post' }] })),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
  })

  it('requires at least one step', () => {
    expect(() =>
      parseVector(JSON.stringify({ name: 'x', currency: 'USD', steps: [] })),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
  })
})
