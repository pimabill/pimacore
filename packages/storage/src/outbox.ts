import type { MigrationStep, OutboxPort, OutboxPortFactory } from '@pimacore/core'
import { newId } from '@pimacore/core'
import { sql } from 'kysely'
import type { Engine } from './capabilities'
import { kyselyFor } from './kysely-dialect'
import { col, type TableDef, table, tableMigrations } from './schema'

/**
 * The kernel outbox table. Writers insert inside their mutation's
 * transaction (via `ModuleRuntime.outbox`); relays claim unpublished rows
 * afterwards. The table is created for every installation by the umbrella
 * `migrate()` alongside module migrations.
 */
export const outboxTable: TableDef = table('pimacore_outbox', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('type').notNull())
  t.column(col.longtext('payload').notNull())
  t.column(col.text('aggregate_type').notNull())
  t.column(col.text('aggregate_id').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.column(col.timestamp('published_at'))
  t.column(col.bigint('attempts').notNull().default(0))
  t.column(col.timestamp('next_attempt_at'))
  t.primaryKey('tenant_id', 'id')
  t.index('ix_outbox_pending', ['tenant_id', 'published_at', 'created_at'])
  t.check(sql`${sql.id('attempts')} >= 0`)
})

export function outboxMigrations(): readonly MigrationStep[] {
  return tableMigrations(outboxTable)
}

export interface OutboxTableRow {
  tenant_id: string
  id: string
  type: string
  payload: string
  aggregate_type: string
  aggregate_id: string
  created_at: string
  published_at: string | null
  attempts: bigint
  next_attempt_at: string | null
}

export interface OutboxDatabase {
  pimacore_outbox: OutboxTableRow
}

function stablePayload(payload: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(payload, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  )
}

/**
 * The outbox writer port, as a `createErp` factory. Inserts are typed
 * Kysely queries on the caller's transaction handle; the payload is JSON
 * text with bigints rendered as strings (the wire format everywhere).
 */
export function createOutboxPort(engine: Engine): OutboxPortFactory {
  return (resolveDb, clock): OutboxPort => ({
    async append(ctx, input) {
      const scoped = await resolveDb(ctx)
      const db = kyselyFor<OutboxDatabase>(scoped, engine)
      await db
        .insertInto('pimacore_outbox')
        .values({
          tenant_id: scoped.tenantId,
          id: newId(clock.now().getTime()),
          type: input.type,
          payload: stablePayload(input.payload),
          aggregate_type: input.aggregateType,
          aggregate_id: input.aggregateId,
          created_at: clock.now().toISOString(),
          published_at: null,
          attempts: 0n,
          next_attempt_at: null,
        })
        .execute()
    },
  })
}
