import {
  ErpError,
  invalidInput,
  knownErrorCodes,
  type MigrationStep,
  type SequencePort,
  type SequencePortFactory,
} from '@pimacore/core'
import { sql } from 'kysely'
import { engineForKind } from './capabilities'
import { kyselyFor } from './kysely-dialect'
import { outboxMigrations } from './outbox'
import { toBigIntValue } from './rows'
import { col, type TableDef, table, tableMigrations } from './schema'
import { scopedTable } from './scoped'

/**
 * The kernel sequence table: one row per tenant and sequence
 * name, holding the last value issued. Every module that numbers things
 * allocates here, so counter logic exists once.
 */
export const sequenceTable: TableDef = table('pimacore_sequence', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('name').notNull())
  t.column(col.bigint('last_value').notNull().default(0))
  t.primaryKey('tenant_id', 'name')
  t.check(sql`${sql.id('last_value')} >= 0`)
})

export interface SequenceTableRow {
  tenant_id: string
  name: string
  last_value: bigint
}

export interface SequenceDatabase {
  pimacore_sequence: SequenceTableRow
}

const SEQUENCE_NAME = /^[A-Za-z0-9_.:-]{1,191}$/

function assertSequenceName(name: string): void {
  if (!SEQUENCE_NAME.test(name)) {
    throw invalidInput(
      `Sequence name ${JSON.stringify(name)} is invalid.`,
      { name },
      'Use 1–191 characters from letters, digits, and _ . : -',
    )
  }
}

/**
 * The sequence allocator as a `createErp` factory. `next` is one atomic
 * upsert-and-increment, which leaves the sequence row exclusively locked for
 * the rest of the host's transaction: numbers are gapless and strictly
 * increasing per tenant and name, and a rolled-back transaction gives its
 * number back.
 *
 * A lock-then-insert design deadlocks on InnoDB: two transactions that both
 * find the row missing take compatible gap locks, then block each other's
 * inserts. A single upsert has no such read-then-write window.
 */
export function createSequencePort(): SequencePortFactory {
  return (resolveDb, dialect): SequencePort => {
    const engine = engineForKind(dialect)
    return {
      async next(ctx, name) {
        assertSequenceName(name)
        const scoped = await resolveDb(ctx)
        const db = kyselyFor<SequenceDatabase>(scoped, engine)
        const insert = db
          .insertInto('pimacore_sequence')
          .values({ tenant_id: scoped.tenantId, name, last_value: 1n })
        await (dialect === 'mysql'
          ? // Unqualified in ON DUPLICATE KEY UPDATE, this is the existing row.
            insert.onDuplicateKeyUpdate({ last_value: sql`${sql.ref('last_value')} + 1` })
          : // PostgreSQL needs the table qualifier: unqualified would be
            // ambiguous with the EXCLUDED pseudo-row.
            insert.onConflict((conflict) =>
              conflict.columns(['tenant_id', 'name']).doUpdateSet({
                last_value: sql`${sql.ref('pimacore_sequence.last_value')} + 1`,
              }),
            )
        ).execute()
        const row = await scopedTable(db, scoped.tenantId, 'pimacore_sequence')
          .select()
          .where('name', '=', name)
          .executeTakeFirst()
        if (row === undefined) {
          throw new ErpError({
            code: knownErrorCodes.RETRYABLE_CONFLICT,
            message: `Sequence ${name} vanished while allocating.`,
            fix: 'Retry the whole transaction; nothing should delete pimacore_sequence rows.',
            retryable: true,
            details: { name },
          })
        }
        return toBigIntValue(row.last_value)
      },

      async current(ctx, name) {
        assertSequenceName(name)
        const scoped = await resolveDb(ctx)
        const db = kyselyFor<SequenceDatabase>(scoped, engine)
        const row = await scopedTable(db, scoped.tenantId, 'pimacore_sequence')
          .select()
          .where('name', '=', name)
          .executeTakeFirst()
        return row === undefined ? 0n : toBigIntValue(row.last_value)
      },
    }
  }
}

/** Tables the kernel itself owns: the outbox and the sequence table. */
export function kernelMigrations(): readonly MigrationStep[] {
  return [...outboxMigrations(), ...tableMigrations(sequenceTable)]
}
