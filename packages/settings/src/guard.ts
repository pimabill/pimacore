import { type Ctx, token } from '@pimacore/core'

/**
 * Lets a module vouch for the settings it owns. `settings.set` asks the
 * guard before it stores a value, and the guard throws to refuse it.
 * Optional, and provided by at most one module.
 */
export interface SettingGuard {
  lock?(ctx: Ctx, key: string): Promise<boolean>
  check(ctx: Ctx, key: string, value: unknown): Promise<void>
}

export const settingGuardApi = token<SettingGuard>('settings.guard')
