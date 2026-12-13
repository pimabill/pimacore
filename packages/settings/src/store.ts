import { type Ctx, ErpError, knownErrorCodes, type ModuleRuntime } from '@pimacore/core'
import { engineForKind, type Kysely, kyselyFor, scopedTable } from '@pimacore/storage'

/** Typed access to tenant settings. Not part of the public API. */

export interface TenantSettingsRow {
  tenant_id: string
  key: string
  value_json: string
  updated_at: string
  updated_by: string
}

export interface SettingsDatabase {
  tenant_settings: TenantSettingsRow
}

export function parseSetting(row: TenantSettingsRow): unknown {
  try {
    return JSON.parse(row.value_json) as unknown
  } catch {
    throw new ErpError({
      code: knownErrorCodes.SCHEMA_OUTDATED,
      message: `Setting ${row.key} holds corrupt JSON.`,
      fix: 'Rewrite the setting with settings.set.',
      details: { key: row.key },
    })
  }
}

export class SettingsStore {
  constructor(
    readonly db: Kysely<SettingsDatabase>,
    readonly tenantId: string,
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<SettingsStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new SettingsStore(
      kyselyFor<SettingsDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
    )
  }

  private table() {
    return scopedTable(this.db, this.tenantId, 'tenant_settings')
  }

  async get(key: string): Promise<TenantSettingsRow | undefined> {
    return this.table().select().where('key', '=', key).executeTakeFirst()
  }

  async all(): Promise<TenantSettingsRow[]> {
    return this.table().select().orderBy('key', 'asc').execute()
  }

  async put(
    key: string,
    json: string,
    actorId: string,
    now: string,
    exists: boolean,
  ): Promise<void> {
    if (exists) {
      await this.table()
        .update()
        .set({ value_json: json, updated_at: now, updated_by: actorId })
        .where('key', '=', key)
        .execute()
    } else {
      await this.table().insert({ key, value_json: json, updated_at: now, updated_by: actorId })
    }
  }
}
