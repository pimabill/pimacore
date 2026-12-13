import { invalidInput } from '@pimacore/core'
import type {
  DeleteQueryBuilder,
  Insertable,
  Kysely,
  Selectable,
  SelectQueryBuilder,
  UpdateQueryBuilder,
  UpdateResult,
} from 'kysely'
import type { Engine } from './capabilities'

/**
 * The tenant-predicate builder, typed end to end. A tenant-scoped table can
 * only be reached through a scoped Kysely handle, and every builder here
 * carries `tenant_id` from the scope — a query without a tenant predicate
 * cannot be constructed. Column names, insert shapes and result types are
 * checked by the compiler against each module's DB interface.
 */

export type TenantTableNames<DB> = {
  [K in keyof DB]: DB[K] extends { tenant_id: string } ? K : never
}[keyof DB]

export interface ScopedTable<DB, T extends TenantTableNames<DB> & string> {
  insert(values: Omit<Insertable<DB[T]>, 'tenant_id'> & { tenant_id?: string }): Promise<void>
  select(): SelectQueryBuilder<DB, T, Selectable<DB[T]>>
  update(): UpdateQueryBuilder<DB, T, T, UpdateResult>
  deleteFrom(): DeleteQueryBuilder<DB, T, never>
}

/** Bind a tenant-scoped table to a tenant. There is no unscoped variant. */
export function scopedTable<DB, T extends TenantTableNames<DB> & string>(
  db: Kysely<DB>,
  tenantId: string,
  table: T,
): ScopedTable<DB, T> {
  if (tenantId.length === 0) {
    throw invalidInput('A scoped table needs a tenant id before any query can be built.')
  }
  // The one internal cast: inside this generic helper TS cannot prove the
  // table has a `tenant_id` column, so builders are constructed against a
  // concrete string-indexed view and returned through the fully typed
  // interface above. Callers only ever see ScopedTable<DB, T> with checked
  // column names, and every builder is pre-filtered on tenant_id.
  type AnyRow = { tenant_id: string } & Record<string, unknown>
  const k = db as unknown as Kysely<Record<string, AnyRow>>
  const tableName = table as string
  return {
    async insert(values) {
      const tenantValue = (values as { tenant_id?: unknown }).tenant_id
      if (tenantValue !== undefined && tenantValue !== tenantId) {
        throw invalidInput(
          `Row belongs to tenant ${String(tenantValue)}, this scope is ${tenantId}.`,
          { table },
        )
      }
      await k
        .insertInto(tableName)
        .values({ ...values, tenant_id: tenantId } as never)
        .execute()
    },
    select: () =>
      k
        .selectFrom(tableName)
        .selectAll()
        .where('tenant_id', '=', tenantId) as unknown as SelectQueryBuilder<
        DB,
        T,
        Selectable<DB[T]>
      >,
    update: () =>
      k.updateTable(tableName).where('tenant_id', '=', tenantId) as unknown as UpdateQueryBuilder<
        DB,
        T,
        T,
        UpdateResult
      >,
    deleteFrom: () =>
      k.deleteFrom(tableName).where('tenant_id', '=', tenantId) as unknown as DeleteQueryBuilder<
        DB,
        T,
        never
      >,
  }
}

/**
 * Apply a row lock where the engine has one. SQLite is single-writer: the
 * Kysely SQLite compiler would emit an invalid locking clause, so locks are
 * skipped there and correctness comes from serialised transactions.
 */
export function shareLock<Q extends { forShare(): Q }>(builder: Q, engine: Engine): Q {
  return engine === 'sqlite' ? builder : builder.forShare()
}

export function exclusiveLock<Q extends { forUpdate(): Q }>(builder: Q, engine: Engine): Q {
  return engine === 'sqlite' ? builder : builder.forUpdate()
}
