import {
  defineCommand,
  defineQuery,
  optionalDep,
  type PublicOperations,
  SERIES_PATTERN,
  s,
} from '@pimacore/core'
import { settingGuardApi } from './guard'
import { parseSetting, SettingsStore } from './store'

const settingKey = s.string({ min: 1, max: 191 })

/** The kernel sequence behind a settings number series. */
export function seriesSequence(series: string): string {
  return `settings.series:${series}`
}

export const setSetting = defineCommand({
  name: 'settings.set',
  permission: 'settings.write',
  description:
    'Store a JSON value under a key for this tenant. A module that owns a key may refuse a value it cannot accept.',
  input: s.object({ key: settingKey, value: s.json() }),
  async handler(cx, input): Promise<void> {
    const json = JSON.stringify(input.value)
    const store = await SettingsStore.open(cx.runtime, cx.ctx)
    const guard = optionalDep(cx.runtime, settingGuardApi)
    const current = await guard?.lock?.(cx.ctx, input.key)
    const existing = await store.get(input.key, current)
    if (existing?.value_json === json) {
      cx.unchanged('value already set')
      return
    }
    await guard?.check(cx.ctx, input.key, input.value)
    await store.put(
      input.key,
      json,
      cx.ctx.actor.id,
      cx.runtime.clock.now().toISOString(),
      existing !== undefined,
    )
    cx.audit({
      action: 'settings.changed',
      entityType: 'tenant_settings',
      entityId: input.key,
      changes: { value: { from: existing?.value_json ?? null, to: json } },
    })
    cx.emit({
      type: 'settings.changed',
      payload: { key: input.key, value: input.value },
      aggregateType: 'tenant_settings',
      aggregateId: input.key,
    })
  },
})

export const nextNumber = defineCommand({
  name: 'settings.series.next',
  permission: 'settings.write',
  description:
    'Draw the next number from a named series. Numbers are gapless: a rolled-back transaction returns its number.',
  input: s.object({ series: s.string({ min: 1, max: 32, pattern: SERIES_PATTERN }) }),
  async handler(cx, input): Promise<string> {
    const value = await cx.runtime.sequences.next(cx.ctx, seriesSequence(input.series))
    const number = value.toString().padStart(6, '0')
    cx.audit({
      action: 'settings.number.allocated',
      entityType: 'number_series',
      entityId: input.series,
      changes: { last_number: { from: null, to: number } },
    })
    return number
  },
})

export const getSetting = defineQuery({
  name: 'settings.get',
  permission: 'settings.read',
  description: 'Read the JSON value stored under a key, or null.',
  input: s.object({ key: settingKey }),
  async handler(cx, input): Promise<unknown> {
    const store = await SettingsStore.open(cx.runtime, cx.ctx)
    const row = await store.get(input.key)
    return row === undefined ? null : parseSetting(row)
  },
})

export const listSettings = defineQuery({
  name: 'settings.list',
  permission: 'settings.read',
  description: 'Every setting for this tenant, keyed by name.',
  input: s.object({}),
  async handler(cx): Promise<Record<string, unknown>> {
    const store = await SettingsStore.open(cx.runtime, cx.ctx)
    return Object.fromEntries((await store.all()).map((row) => [row.key, parseSetting(row)]))
  },
})

export const settingsCommands = [setSetting, nextNumber] as const
export const settingsQueries = [getSetting, listSettings] as const

/** The settings module's public operations by name, with their input and result types, for typed clients. */
export type SettingsOperations = PublicOperations<
  (typeof settingsCommands)[number] | (typeof settingsQueries)[number]
>
