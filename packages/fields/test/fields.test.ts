import { describe, expect, it } from 'vitest'
import { normaliseFieldValue } from '../src/domain'
import type { FieldDefinition } from '../src/types'

function definition(overrides: Partial<FieldDefinition> = {}): FieldDefinition {
  return {
    id: 'fld_1',
    tenantId: 't_1',
    entityType: 'party',
    key: 'nickname',
    label: 'Nickname',
    type: 'text',
    required: false,
    options: null,
    maxLength: null,
    scale: 0,
    position: 0,
    ...overrides,
  }
}

describe('custom field values', () => {
  it('normalises text', () => {
    expect(normaliseFieldValue(definition(), 'Acme').valueText).toBe('Acme')
  })

  it('enforces max length', () => {
    expect(() => normaliseFieldValue(definition({ maxLength: 3 }), 'Acme')).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('stores numbers as scaled bigints', () => {
    expect(normaliseFieldValue(definition({ type: 'number' }), '42').valueNumber).toBe(42n)
    expect(() => normaliseFieldValue(definition({ type: 'number' }), '4.2')).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('requires booleans, not truthy strings', () => {
    expect(normaliseFieldValue(definition({ type: 'boolean' }), true).valueBool).toBe(true)
    expect(() => normaliseFieldValue(definition({ type: 'boolean' }), 'true')).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('rejects impossible dates', () => {
    expect(normaliseFieldValue(definition({ type: 'date' }), '2026-02-28').valueDate).toBe(
      '2026-02-28',
    )
    expect(() => normaliseFieldValue(definition({ type: 'date' }), '2026-02-30')).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('checks enum options', () => {
    const field = definition({ type: 'enum', options: ['retail', 'wholesale'] })
    expect(normaliseFieldValue(field, 'retail').valueText).toBe('retail')
    expect(() => normaliseFieldValue(field, 'other')).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('honours required on null and undefined', () => {
    expect(() => normaliseFieldValue(definition({ required: true }), null)).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
    expect(normaliseFieldValue(definition(), undefined).valueText).toBeNull()
  })

  it('rejects an empty party reference', () => {
    expect(() => normaliseFieldValue(definition({ type: 'party' }), '')).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })
})
