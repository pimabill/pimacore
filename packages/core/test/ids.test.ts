import { describe, expect, it } from 'vitest'
import { ID_LENGTH, idTime, isId, newId } from '../src/ids'

describe('ULIDs', () => {
  it('produces 26 Crockford base32 characters', () => {
    const id = newId()
    expect(id).toHaveLength(ID_LENGTH)
    expect(isId(id)).toBe(true)
  })

  it('is unique across many calls', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId()))
    expect(ids.size).toBe(1000)
  })

  it('is monotonic within the same millisecond', () => {
    const at = 1_767_225_600_000
    const first = newId(at)
    const second = newId(at)
    const third = newId(at)
    expect(second > first).toBe(true)
    expect(third > second).toBe(true)
  })

  it('encodes the timestamp', () => {
    const at = Date.UTC(2026, 11, 12, 9, 30, 0)
    expect(idTime(newId(at)).toISOString()).toBe('2026-12-12T09:30:00.000Z')
  })

  it('rejects ambiguous and invalid input', () => {
    expect(isId('0000000000000000000000000O')).toBe(false)
    expect(isId('too-short')).toBe(false)
    expect(() => newId(-1)).toThrow(RangeError)
    expect(() => idTime('nope')).toThrow(RangeError)
  })
})
