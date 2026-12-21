import {
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  provide,
  token,
} from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import {
  getSetting,
  listSettings,
  nextNumber,
  setSetting,
  settingsCommands,
  settingsQueries,
} from './operations'
import { settingsTables } from './schema'
import { parseSetting, SettingsStore } from './store'

/** Tenant preferences and number series. Every method runs a command or query. */
export interface SettingsService {
  get(ctx: Ctx, key: string): Promise<unknown>
  list(ctx: Ctx): Promise<Record<string, unknown>>
  set(ctx: Ctx, key: string, value: unknown): Promise<void>
  /** The next number in a series, zero-padded to six digits. Gapless. */
  nextNumber(ctx: Ctx, series: string): Promise<string>
}

/** What other modules may call: reads that the caller's own operation already authorized. */
export interface SettingsInternal {
  get(ctx: Ctx, key: string, current?: boolean): Promise<unknown>
}

export const settingsApi = token<SettingsInternal>('settings')

export function createSettingsService(runtime: ModuleRuntime): SettingsService {
  return {
    get: (ctx, key) => runtime.run(getSetting, ctx, { key }),
    list: (ctx) => runtime.run(listSettings, ctx, {}),
    set: (ctx, key, value) => runtime.run(setSetting, ctx, { key, value }),
    nextNumber: (ctx, series) => runtime.run(nextNumber, ctx, { series }),
  }
}

export function settings(): ModuleManifest<{
  settings: (runtime: ModuleRuntime) => SettingsService
}> {
  return defineModule({
    id: 'settings',
    version: '0.1.0',
    tables: settingsTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: settingsTables.flatMap((def) => tableMigrations(def)),
    services: { settings: createSettingsService },
    provides: [
      provide(settingsApi, (runtime) => ({
        get: async (ctx, key, current = false) => {
          if (!current) return runtime.runInternal(getSetting, ctx, { key })
          const row = await (await SettingsStore.open(runtime, ctx)).get(key, true)
          return row === undefined ? null : parseSetting(row)
        },
      })),
    ],
    commands: settingsCommands,
    queries: settingsQueries,
    emits: ['settings.changed'],
    listensTo: [],
    permissions: ['settings.read', 'settings.write'],
  })
}
