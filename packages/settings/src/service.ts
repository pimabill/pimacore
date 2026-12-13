import {
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  SERIES_PATTERN,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  sql,
  tableMigrations,
  toBigIntValue,
} from '@pimacore/storage'
import { settingsTables } from './schema'

export interface TenantSettingsRow {
  tenant_id: string
  key: string
  value_json: string
  updated_at: string
  updated_by: string
}

export interface SettingsSequenceRow {
  tenant_id: string
  series: string
  next_value: bigint
}

export interface SettingsDatabase {
  tenant_settings: TenantSettingsRow
  settings_sequence: SettingsSequenceRow
}

export interface SettingsService {
  get(ctx: Ctx, key: string): Promise<unknown>
  set(ctx: Ctx, key: string, value: unknown): Promise<void>
  /** Gapless numbering is opt-in per series; gap-tolerant is the default. */
  nextNumber(ctx: Ctx, series: string): Promise<string>
}

function assertKey(key: string): void {
  if (key.trim().length === 0) {
    throw invalidInput('Settings key must be non-empty.')
  }
  if (key.length > 191) {
    throw invalidInput('Settings key is too long (max 191 characters).', { key })
  }
}

function serialise(value: unknown): string {
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    json = undefined
  }
  if (json === undefined) {
    throw invalidInput('Setting value must be JSON-serialisable.')
  }
  return json
}

export function createSettingsService(runtime: ModuleRuntime): SettingsService {
  const engine = engineForKind(runtime.dialect)

  const dbOf = async (
    ctx: Ctx,
  ): Promise<{ db: Kysely<SettingsDatabase>; tenantId: string; executor: SqlExecutor }> => {
    const scoped = await runtime.resolveDb(ctx)
    return {
      db: kyselyFor<SettingsDatabase>(scoped, engine),
      tenantId: scoped.tenantId,
      executor: scoped.executor,
    }
  }

  return {
    async get(ctx: Ctx, key: string): Promise<unknown> {
      assertPermission(ctx, 'settings.read')
      assertKey(key)
      const { db, tenantId } = await dbOf(ctx)
      const row = await scopedTable(db, tenantId, 'tenant_settings')
        .select()
        .where('key', '=', key)
        .executeTakeFirst()
      if (row === undefined) return null
      try {
        return JSON.parse(row.value_json) as unknown
      } catch {
        throw new ErpError({
          code: knownErrorCodes.SCHEMA_OUTDATED,
          message: `Setting ${key} holds corrupt JSON.`,
          fix: 'Rewrite the setting with settings.set.',
          details: { key },
        })
      }
    },

    async set(ctx: Ctx, key: string, value: unknown): Promise<void> {
      assertPermission(ctx, 'settings.write')
      assertKey(key)
      const json = serialise(value)
      const { db, tenantId } = await dbOf(ctx)
      const tableRef = scopedTable(db, tenantId, 'tenant_settings')
      const existing = await tableRef.select().where('key', '=', key).executeTakeFirst()
      const now = runtime.clock.now().toISOString()
      if (existing === undefined) {
        await tableRef.insert({
          key,
          value_json: json,
          updated_at: now,
          updated_by: ctx.actor.id,
        })
      } else {
        await tableRef
          .update()
          .set({ value_json: json, updated_at: now, updated_by: ctx.actor.id })
          .where('key', '=', key)
          .execute()
      }
      await runtime.audit(ctx, {
        action: 'settings.changed',
        entityType: 'tenant_settings',
        entityId: key,
        changes: {
          value: { from: existing?.value_json ?? null, to: json },
        },
      })
      await runtime.outbox(ctx, {
        type: 'settings.changed',
        payload: { key, value: JSON.parse(json) as unknown },
        aggregateType: 'tenant_settings',
        aggregateId: key,
      })
    },

    async nextNumber(ctx: Ctx, series: string): Promise<string> {
      assertPermission(ctx, 'settings.write')
      if (!SERIES_PATTERN.test(series)) {
        throw invalidInput(`Series must match ${SERIES_PATTERN.source}.`, { series })
      }
      const { db, tenantId, executor } = await dbOf(ctx)
      const counters = scopedTable(db, tenantId, 'settings_sequence')
      const existing = await counters.select().where('series', '=', series).executeTakeFirst()
      if (existing === undefined) {
        await insertToleratingUnique(executor, runtime.dialect, async () => {
          await counters.insert({ series, next_value: 0n })
        })
      }
      const locked = await exclusiveLock(
        counters.select().where('series', '=', series),
        engine,
      ).executeTakeFirst()
      if (locked === undefined) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `Settings sequence ${series} vanished mid-allocation.`,
          fix: 'Retry the whole transaction.',
          retryable: true,
        })
      }
      await counters
        .update()
        .set({ next_value: sql<bigint>`next_value + 1` })
        .where('series', '=', series)
        .execute()
      const after = await counters.select().where('series', '=', series).executeTakeFirst()
      if (after === undefined) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `Settings sequence ${series} vanished mid-allocation.`,
          fix: 'Retry the whole transaction.',
          retryable: true,
        })
      }
      return Number(toBigIntValue(after.next_value)).toString().padStart(6, '0')
    },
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
    emits: ['settings.changed'],
    listensTo: [],
    permissions: ['settings.read', 'settings.write'],
  })
}
