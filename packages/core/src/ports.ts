import type { Ctx } from './ctx'

/**
 * The storage port. Every database operation in PimaCore goes through this
 * interface, bound to the host's own transaction.
 *
 * Adapters are deliberately tiny: a `pg` PoolClient, a `mysql2` connection, a
 * `better-sqlite3` database, Drizzle's transaction handle and Prisma's `tx.sql`
 * can all satisfy it. The kit never owns a connection or a commit.
 */
/**
 * The SQL dialect family an executor speaks. Storage adapters stamp this on
 * the executors they create; host adapters for other clients set it manually.
 * MariaDB speaks the MySQL dialect.
 */
export type DialectKind = 'postgres' | 'mysql' | 'sqlite'

export interface SqlExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>
  execute(sql: string, params?: readonly unknown[]): Promise<{ affected: number }>
  /** Set by `@pimacore/storage` adapters. `createErp` needs it to bind SQL. */
  readonly dialect?: DialectKind
}

export interface TransactionRunner {
  transaction<T>(run: (executor: SqlExecutor) => Promise<T>): Promise<T>
}

/** What a dialect can do. The kernel picks a strategy; it never checks a name. */
export type CapabilityName =
  | 'sharedLock'
  | 'exclusiveLock'
  | 'insertIgnore'
  | 'returning'
  | 'ddlInTransaction'
  | 'triggers'
  | 'deferrableConstraints'
  | 'skipLocked'
  | 'rls'
  | 'singleWriter'

/** One changed field in an audit event. `from` is null for a creation. */
export interface AuditChangeInput {
  readonly from: unknown
  readonly to: unknown
}

/**
 * The mandatory audit sink contract. Every mutation in the kernel emits
 * through this port, inside the same transaction; it cannot be disabled.
 * The `@pimacore/audit` module implements it and `createErp` wires it.
 */
export interface AuditAppendInput {
  readonly action: string
  readonly entityType: string
  readonly entityId: string
  readonly changes: Readonly<Record<string, AuditChangeInput>>
}

export interface AuditSink {
  /** Write one entry. The kernel ignores the result; implementations may return the stored event. */
  append(ctx: Ctx, input: AuditAppendInput): Promise<unknown>
}

/**
 * Transactional outbox write side. Events are inserted in the same
 * transaction as the mutation and relayed after the host commits; the kit
 * deliberately has no post-commit hooks, because it cannot observe a
 * host-owned commit.
 */
export interface OutboxAppendInput {
  readonly type: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly aggregateType: string
  readonly aggregateId: string
}

export interface OutboxEvent extends OutboxAppendInput {
  readonly id: string
  readonly tenantId: string
  readonly createdAt: string
  readonly publishedAt: string | null
  readonly attempts: number
  readonly nextAttemptAt: string | null
}

export interface OutboxPort {
  append(ctx: Ctx, input: OutboxAppendInput): Promise<void>
}

/**
 * Transactional number allocation. `next` returns the next value
 * of a named sequence for the request's tenant, starting at 1. Allocation
 * locks the sequence row until the host commits, so numbers are gapless: a
 * rolled-back transaction gives its number back.
 */
export interface SequencePort {
  next(ctx: Ctx, name: string): Promise<bigint>
  /** The last value issued for the tenant, or 0 when none has been. Takes no lock. */
  current(ctx: Ctx, name: string): Promise<bigint>
}
