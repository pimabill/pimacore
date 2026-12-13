import type { MigrationStep, OutboxPort, OutboxPortFactory } from '@pimacore/core'
import { type Clock, newId, type OutboxEvent, type SqlExecutor, systemClock } from '@pimacore/core'
import { sql } from 'kysely'
import type { Engine } from './capabilities'
import { createKysely, kyselyFor } from './kysely-dialect'
import { toBigIntValue, toIsoString, toNullableIso } from './rows'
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
  t.column(col.longtext('last_error'))
  // Set once an event has failed maxAttempts times; the relay stops trying it.
  t.column(col.timestamp('dead_at'))
  t.primaryKey('tenant_id', 'id')
  t.index('ix_outbox_pending', ['tenant_id', 'published_at', 'created_at'])
  // The relay serves every tenant in a database, so it scans by delivery state.
  t.index('ix_outbox_due', ['published_at', 'dead_at', 'created_at'])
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
  last_error: string | null
  dead_at: string | null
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
          last_error: null,
          dead_at: null,
        })
        .execute()
    },
  })
}

export interface OutboxRelayOptions {
  /**
   * A connection outside any host transaction. The relay runs single
   * statements in autocommit mode and never begins a transaction itself.
   */
  readonly db: SqlExecutor
  readonly engine: Engine
  /** For schema-per-tenant placement: the schema whose outbox to relay. */
  readonly schema?: string
  /**
   * Deliver one event: to a queue, a webhook, a projection. Resolve once it
   * is durably handed over; throw to retry later. Delivery is at least
   * once, so make the receiver idempotent on `event.id`.
   */
  readonly publish: (event: OutboxEvent) => Promise<void>
  /** Events claimed per `runOnce`. Default 100. */
  readonly batchSize?: number
  /** Failures before an event is set aside as dead. Default 10. */
  readonly maxAttempts?: number
  /** Delay before retry after the nth failure, in ms. Default 1 s doubling to at most 1 h. */
  readonly backoff?: (attempts: number) => number
  /**
   * How long a claim holds before another relay may take the event, in ms.
   * Covers a relay that crashed mid-publish. Default 5 minutes; keep it
   * longer than a publish takes.
   */
  readonly leaseMs?: number
  readonly clock?: Clock
}

export interface OutboxRelayRun {
  /** Events this run took. */
  readonly claimed: number
  readonly published: number
  /** Failed and scheduled for retry. */
  readonly retried: number
  /** Failed for the last allowed time and set aside. */
  readonly dead: number
}

export interface OutboxRelay {
  /** Claim due events, publish them in creation order, and record the outcome. */
  runOnce(): Promise<OutboxRelayRun>
  /** Events set aside after `maxAttempts` failures, oldest first. */
  dead(limit?: number): Promise<OutboxEvent[]>
  /** Put a dead event back in the queue with its attempts reset. */
  retry(tenantId: string, eventId: string): Promise<boolean>
}

const defaultBackoff = (attempts: number): number => Math.min(1000 * 2 ** (attempts - 1), 3_600_000)

function rowToEvent(row: OutboxTableRow): OutboxEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    type: row.type,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    createdAt: toIsoString(row.created_at),
    publishedAt: toNullableIso(row.published_at),
    attempts: Number(toBigIntValue(row.attempts)),
    nextAttemptAt: toNullableIso(row.next_attempt_at),
  }
}

/**
 * Delivers outbox events after the host commits. Run `runOnce` on a timer
 * or after a request. Several relays may run at once: each event is claimed
 * by a single conditional update, so only one relay publishes it while the
 * claim holds.
 */
export function createOutboxRelay(options: OutboxRelayOptions): OutboxRelay {
  const db = createKysely<OutboxDatabase>(options.db, options.engine, options.schema)
  const clock = options.clock ?? systemClock
  const batchSize = options.batchSize ?? 100
  const maxAttempts = options.maxAttempts ?? 10
  const backoff = options.backoff ?? defaultBackoff
  const leaseMs = options.leaseMs ?? 300_000
  const at = (offsetMs: number): string => new Date(clock.now().getTime() + offsetMs).toISOString()

  return {
    async runOnce() {
      const now = at(0)
      const due = await db
        .selectFrom('pimacore_outbox')
        .selectAll()
        .where('published_at', 'is', null)
        .where('dead_at', 'is', null)
        .where((eb) => eb.or([eb('next_attempt_at', 'is', null), eb('next_attempt_at', '<=', now)]))
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(batchSize)
        .execute()
      let claimed = 0
      let published = 0
      let retried = 0
      let dead = 0
      for (const row of due) {
        const attempts = Number(toBigIntValue(row.attempts)) + 1
        const claim = await db
          .updateTable('pimacore_outbox')
          .set({ attempts: BigInt(attempts), next_attempt_at: at(leaseMs) })
          .where('tenant_id', '=', row.tenant_id)
          .where('id', '=', row.id)
          .where('published_at', 'is', null)
          .where('dead_at', 'is', null)
          .where('attempts', '=', toBigIntValue(row.attempts))
          .executeTakeFirst()
        if (claim.numUpdatedRows === 0n) continue
        claimed += 1
        try {
          await options.publish(rowToEvent({ ...row, attempts: BigInt(attempts) }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const final = attempts >= maxAttempts
          await db
            .updateTable('pimacore_outbox')
            .set({
              last_error: message.slice(0, 4000),
              next_attempt_at: final ? null : at(backoff(attempts)),
              dead_at: final ? at(0) : null,
            })
            .where('tenant_id', '=', row.tenant_id)
            .where('id', '=', row.id)
            .execute()
          if (final) dead += 1
          else retried += 1
          continue
        }
        await db
          .updateTable('pimacore_outbox')
          .set({ published_at: at(0), next_attempt_at: null, last_error: null })
          .where('tenant_id', '=', row.tenant_id)
          .where('id', '=', row.id)
          .execute()
        published += 1
      }
      return { claimed, published, retried, dead }
    },

    async dead(limit = 100) {
      const rows = await db
        .selectFrom('pimacore_outbox')
        .selectAll()
        .where('dead_at', 'is not', null)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(limit)
        .execute()
      return rows.map(rowToEvent)
    },

    async retry(tenantId, eventId) {
      const result = await db
        .updateTable('pimacore_outbox')
        .set({ dead_at: null, attempts: 0n, next_attempt_at: null })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', eventId)
        .where('dead_at', 'is not', null)
        .executeTakeFirst()
      return result.numUpdatedRows > 0n
    },
  }
}
