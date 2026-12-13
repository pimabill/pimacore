import { audit } from '@pimacore/audit'
import type { Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { type SettingsService, settings } from '../src/index'

export type SettingsModule = ReturnType<typeof settings>
export type AuditModule = ReturnType<typeof audit>

export interface BootedSettings {
  readonly executor: SqlExecutor
  readonly erp: Erp<readonly [AuditModule, SettingsModule]>
  readonly settings: SettingsService
}

export async function bootSettings(): Promise<BootedSettings> {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit(), settings()] })
  return { executor: db.executor, erp, settings: erp.settings }
}

export const SETTINGS_PERMISSIONS: readonly string[] = [
  'settings.read',
  'settings.write',
  'audit.read',
  'audit.verify',
  'audit.export',
]

export function settingsCtx(
  tenantId = 't_conf',
  permissions: readonly string[] = SETTINGS_PERMISSIONS,
): Ctx {
  return {
    tenantId,
    actor: { id: 'u_tester', type: 'user', displayName: 'Tester' },
    permissions: new Set(permissions),
  }
}
