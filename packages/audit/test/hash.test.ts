import { describe, expect, it } from 'vitest'
import { type AuditAppendInput, hashEvent, stableStringify } from '../src/types'

function event(overrides: Partial<AuditAppendInput> = {}): AuditAppendInput {
  return {
    tenantId: 't_1',
    seq: 1,
    id: '01JB0000000000000000000000',
    actorId: 'u_1',
    actorType: 'user',
    action: 'document.posted',
    entityType: 'document',
    entityId: 'doc_1',
    changes: { status: { from: 'draft', to: 'posted' } },
    requestId: 'req_1',
    at: '2026-12-12T09:30:00.000Z',
    ...overrides,
  }
}

describe('audit hashing', () => {
  it('canonicalises key order', () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }))
    expect(stableStringify({ list: [{ b: 1, a: 2 }] })).toBe('{"list":[{"a":2,"b":1}]}')
  })

  it('produces the same hash for the same event', () => {
    expect(hashEvent(event())).toBe(hashEvent(event()))
  })

  it('changes when any field changes', () => {
    const base = hashEvent(event())
    const variants = [
      event({ seq: 2 }),
      event({ actorId: 'u_2' }),
      event({ action: 'document.voided' }),
      event({ entityId: 'doc_2' }),
      event({ at: '2026-12-12T09:30:01.000Z' }),
      event({ changes: { status: { from: 'draft', to: 'void' } } }),
      event({ requestId: null }),
    ]
    for (const variant of variants) expect(hashEvent(variant)).not.toBe(base)
  })

  it('is a 64-character hex digest', () => {
    expect(hashEvent(event())).toMatch(/^[0-9a-f]{64}$/)
  })
})
