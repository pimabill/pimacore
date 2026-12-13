import { describe, expect, it } from 'vitest'
import { defineConfig } from '../src/config'

describe('defineConfig', () => {
  it('applies defaults', () => {
    const config = defineConfig()
    expect(config.audit.mode).toBe('anchored')
    expect(config.audit.anchorEvery).toBe(1000)
    expect(config.profile).toBe('full')
    expect(config.gaplessSeries).toEqual([])
  })

  it('keeps an explicit mode and redact hook', () => {
    const redact = (changes: unknown) => changes as never
    const config = defineConfig({ audit: { mode: 'chained', anchorEvery: 5, redact } })
    expect(config.audit.mode).toBe('chained')
    expect(config.audit.anchorEvery).toBe(5)
    expect(config.audit.redact).toBe(redact)
  })

  it('rejects a non-positive anchorEvery', () => {
    expect(() => defineConfig({ audit: { anchorEvery: 0 } })).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('rejects unknown modes and profiles', () => {
    expect(() => defineConfig({ audit: { mode: 'nope' as never } })).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
    expect(() => defineConfig({ profile: 'nope' as never, gaplessSeries: ['INV'] })).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })
})
