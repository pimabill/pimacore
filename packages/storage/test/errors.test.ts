import { describe, expect, it } from 'vitest'
import { isAlreadyExistsError, isUniqueViolation } from '../src/index'

/** How query builders and ORMs wrap a driver error: their own message, the driver's error as `cause`. */
class WrappedQueryError extends Error {
  constructor(query: string, cause: unknown) {
    super(`Failed query: ${query}`, { cause })
  }
}

describe('driver error classification', () => {
  it('recognises unique violations from each engine', () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true)
    expect(isUniqueViolation({ code: 'ER_DUP_ENTRY', errno: 1062 })).toBe(true)
    expect(isUniqueViolation(new Error('UNIQUE constraint failed: ledger_idempotency.key'))).toBe(
      true,
    )
    expect(isUniqueViolation({ code: '23503' })).toBe(false)
  })

  it('looks through an error that wraps the driver error', () => {
    const pg = Object.assign(new Error('duplicate key'), { code: '23505' })
    expect(isUniqueViolation(new WrappedQueryError('insert into ledger_idempotency', pg))).toBe(
      true,
    )
    expect(
      isUniqueViolation(new WrappedQueryError('insert', new WrappedQueryError('insert', pg))),
    ).toBe(true)
    const exists = Object.assign(new Error('relation exists'), { code: '42P07' })
    expect(isAlreadyExistsError(new WrappedQueryError('create table party', exists))).toBe(true)
    expect(isUniqueViolation(new WrappedQueryError('insert', new Error('connection reset')))).toBe(
      false,
    )
  })

  it('treats a column that is already there as an applied step', () => {
    expect(isAlreadyExistsError({ code: '42701' })).toBe(true)
    expect(isAlreadyExistsError({ code: 'ER_DUP_FIELDNAME', errno: 1060 })).toBe(true)
    expect(isAlreadyExistsError(new Error('duplicate column name: account_id'))).toBe(true)
    expect(isAlreadyExistsError({ code: '42703' })).toBe(false)
  })

  it('stops on an error that causes itself', () => {
    const loop: { cause?: unknown; message: string } = { message: 'loop' }
    loop.cause = loop
    expect(isUniqueViolation(loop)).toBe(false)
  })
})
