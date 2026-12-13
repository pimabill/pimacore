import type { ScopedDb, SqlExecutor } from '@pimacore/core'
import {
  type Dialect,
  type Driver,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from 'kysely'
import type { Engine } from './capabilities'
import { ExecutorDriver } from './kysely-driver'

/**
 * Reuses Kysely's query compiler and adapter for each engine, but swaps the
 * driver for one bound to an existing executor. `beginTransaction` throws:
 * the host owns the transaction.
 */
export function executorDialect(engine: Engine, driver: Driver): Dialect {
  switch (engine) {
    case 'postgres':
      return {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      }
    case 'mysql':
    case 'mariadb':
      return {
        createAdapter: () => new MysqlAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new MysqlIntrospector(db),
        createQueryCompiler: () => new MysqlQueryCompiler(),
      }
    case 'sqlite':
      return {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      }
  }
}

/** A Kysely instance that executes on the host's transaction. */
export function createKysely<DB>(
  executor: SqlExecutor,
  engine: Engine,
  schema?: string,
): Kysely<DB> {
  const base = new Kysely<DB>({
    dialect: executorDialect(engine, new ExecutorDriver(executor, engine)),
  })
  return schema === undefined ? base : base.withSchema(schema)
}

const kyselyCache = new WeakMap<SqlExecutor, Map<string, Kysely<unknown>>>()

const compileOnlyCache = new Map<Engine, Kysely<unknown>>()

const compileOnlyExecutor: SqlExecutor = {
  async query(): Promise<never> {
    throw new Error('compile-only Kysely instance must not execute queries')
  },
  async execute(): Promise<never> {
    throw new Error('compile-only Kysely instance must not execute queries')
  },
}

/**
 * A Kysely instance for one engine that only compiles — used to render
 * seed/reference statements into migration SQL without a live executor.
 * Executing through it throws; the host's executor runs the output.
 */
export function compileOnlyKysely<DB>(engine: Engine): Kysely<DB> {
  const cached = compileOnlyCache.get(engine)
  if (cached !== undefined) return cached as Kysely<DB>
  const created = new Kysely<DB>({
    dialect: executorDialect(engine, new ExecutorDriver(compileOnlyExecutor, engine)),
  })
  compileOnlyCache.set(engine, created as Kysely<unknown>)
  return created
}

/**
 * The typed handle for a scoped tenant: one cached Kysely instance per
 * executor+schema+engine. This is the only way module code reaches the
 * database — a `ScopedDb` in, a fully typed `Kysely<DB>` out, still bound
 * to the host's transaction.
 */
export function kyselyFor<DB>(scoped: ScopedDb, engine: Engine): Kysely<DB> {
  const key = `${engine}:${scoped.schema ?? ''}`
  let byKey = kyselyCache.get(scoped.executor)
  if (byKey === undefined) {
    byKey = new Map()
    kyselyCache.set(scoped.executor, byKey)
  }
  const cached = byKey.get(key)
  if (cached !== undefined) return cached as Kysely<DB>
  const created = createKysely<DB>(scoped.executor, engine, scoped.schema)
  byKey.set(key, created as Kysely<unknown>)
  return created
}
