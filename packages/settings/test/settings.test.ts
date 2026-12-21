import { audit } from '@pimacore/audit'
import { defineModule, ErpError, provide } from '@pimacore/core'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { settingGuardApi, settings } from '../src/index'
import { bootSettings, settingsCtx } from './boot'

describe('settings service', () => {
  it('round-trips values, overwrites, and isolates tenants', async () => {
    const booted = await bootSettings()
    expect(booted).not.toBeNull()
    const { settings, erp } = booted
    const ctx = settingsCtx()
    const other = settingsCtx('t_other')

    expect(await settings.get(ctx, 'missing')).toBeNull()
    await settings.set(ctx, 'ui.theme', 'dark')
    await settings.set(ctx, 'limits.max', 42)
    await settings.set(ctx, 'nested', { a: [1, 2] })
    expect(await settings.get(ctx, 'ui.theme')).toBe('dark')
    expect(await settings.get(ctx, 'limits.max')).toBe(42)
    expect(await settings.get(ctx, 'nested')).toEqual({ a: [1, 2] })

    await settings.set(ctx, 'ui.theme', 'light')
    expect(await settings.get(ctx, 'ui.theme')).toBe('light')
    expect(await settings.get(other, 'ui.theme')).toBeNull()

    const events = await erp.audit.timeline(ctx, 'tenant_settings', 'ui.theme')
    expect(events.length).toBeGreaterThan(0)
    expect(events[events.length - 1]?.action).toBe('settings.changed')
  })

  it('allocates padded gapless numbers per series and tenant', async () => {
    const booted = await bootSettings()
    expect(booted).not.toBeNull()
    const { settings } = booted
    const ctx = settingsCtx()
    expect(await settings.nextNumber(ctx, 'INV')).toBe('000001')
    expect(await settings.nextNumber(ctx, 'INV')).toBe('000002')
    expect(await settings.nextNumber(ctx, 'RCPT')).toBe('000001')
    expect(await settings.nextNumber(settingsCtx('t_other'), 'INV')).toBe('000001')
  })

  it('denies writes without permission and rejects bad input', async () => {
    const booted = await bootSettings()
    expect(booted).not.toBeNull()
    const { settings } = booted
    await expect(settings.set(settingsCtx('t_conf', []), 'k', 1)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(settings.get(settingsCtx('t_conf', []), 'k')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(settings.set(settingsCtx(), '', 1)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(settings.nextNumber(settingsCtx(), 'bad series!')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('asks the module that owns a key before storing a value, and leaves other keys alone', async () => {
    const checked: string[] = []
    const guard = defineModule({
      id: 'guard',
      version: '0.1.0',
      services: {},
      provides: [
        provide(settingGuardApi, () => ({
          check: async (_ctx, key, value) => {
            checked.push(key)
            if (key === 'guarded.mode' && value !== 'safe') {
              throw new ErpError({
                code: 'INVALID_INPUT',
                message: 'guarded.mode must be safe.',
                fix: 'Set guarded.mode to safe.',
              })
            }
          },
        })),
      ],
    })
    const erp = await bootErp({ db: openSqlite(), modules: [audit(), settings(), guard] })
    const ctx = settingsCtx()

    await expect(erp.settings.set(ctx, 'guarded.mode', 'wild')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    expect(await erp.settings.get(ctx, 'guarded.mode')).toBeNull()
    await erp.settings.set(ctx, 'guarded.mode', 'safe')
    await erp.settings.set(ctx, 'ui.theme', 'dark')
    expect(await erp.settings.get(ctx, 'guarded.mode')).toBe('safe')
    expect(await erp.settings.get(ctx, 'ui.theme')).toBe('dark')

    // Saying again what is already stored changes nothing, so the guard is not asked.
    const asked = checked.length
    await erp.settings.set(ctx, 'guarded.mode', 'safe')
    expect(checked.length).toBe(asked)
  })
})
