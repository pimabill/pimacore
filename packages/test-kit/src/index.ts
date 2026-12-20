import { randomBytes } from 'node:crypto'
import {
  type Clock,
  type CreateErpOptions,
  createErp,
  type Erp,
  type ErpConfigInput,
  type ModuleManifest,
  type SqlExecutor,
  sortModules,
  systemClock,
  type TransactionRunner,
} from '@pimacore/core'
import {
  createOutboxPort,
  createSequencePort,
  type Engine,
  kernelMigrations,
  type Mysql2LikeConnection,
  migrationsFromModules,
  mysqlExecutor,
  mysqlPoolTransactions,
  nodeSqliteExecutor,
  nodeSqliteTransactions,
  type PgLikeClient,
  pgExecutor,
  pgPoolTransactions,
  runMigrations,
} from '@pimacore/storage'

/**
 * The one test harness. Every package's tests open engines,
 * migrate and boot through here, so engine handling, profiles and cleanup
 * exist once. SQLite is always available (Node ≥ 22.13 ships `node:sqlite`);
 * PostgreSQL and MySQL run when their URLs are set, and are reported as
 * skipped otherwise — never silently passed.
 */

/** Live engine URLs; a suite for an engine without a URL is skipped. */
export const engineUrls = {
  postgres: process.env.PIMACORE_TEST_PG_URL,
  mysql: process.env.PIMACORE_TEST_MYSQL_URL,
} as const

export interface TestDatabase {
  readonly engine: Engine
  readonly executor: SqlExecutor
  /** A runner that opens each transaction on its own connection, as a host would pass to `createErp`. */
  readonly transactions: TransactionRunner
  /**
   * Run `work` inside a real transaction on its own connection: committed
   * when it resolves, rolled back when it throws. On PostgreSQL and MySQL
   * calls run concurrently on separate pooled connections, which is what
   * locking tests need; SQLite has one connection, so calls must not overlap.
   */
  inTransaction<T>(work: (executor: SqlExecutor) => Promise<T>): Promise<T>
  /** Release connections and drop the scratch schema/database. */
  close(): Promise<void>
}

async function transactionally<T>(
  executor: SqlExecutor,
  begin: string,
  work: (executor: SqlExecutor) => Promise<T>,
): Promise<T> {
  await executor.execute(begin)
  try {
    const result = await work(executor)
    await executor.execute('commit')
    return result
  } catch (error) {
    await executor.execute('rollback').catch(() => undefined)
    throw error
  }
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string) => Parameters<typeof nodeSqliteExecutor>[0]
}

const nodeSqlite = (await import('node:sqlite').catch(() => {
  throw new Error(
    'node:sqlite is unavailable. PimaCore tests need Node >= 22.13 (see package.json engines).',
  )
})) as unknown as NodeSqliteModule

/** A fresh in-memory SQLite database. */
export function openSqlite(): TestDatabase {
  const database = new nodeSqlite.DatabaseSync(':memory:')
  const executor = nodeSqliteExecutor(database)
  return {
    engine: 'sqlite',
    executor,
    transactions: nodeSqliteTransactions(database),
    inTransaction: (work) => transactionally(executor, 'begin immediate', work),
    close: async () => {},
  }
}

let scratchCounter = 0
function scratchName(prefix: string): string {
  scratchCounter += 1
  // Random part: parallel workers each restart the counter, so time + counter alone can collide.
  return `${prefix}_${Date.now().toString(36)}${scratchCounter}_${randomBytes(4).toString('hex')}`
}

export interface PostgresTestDatabase extends TestDatabase {
  readonly pool: import('pg').Pool
  /** The scratch schema this database lives in (also first on `search_path`). */
  readonly schema: string
}

/** A scratch schema on the PostgreSQL at `url`, dropped on close. */
export async function openPostgres(url: string): Promise<PostgresTestDatabase> {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: url })
  const client = await pool.connect()
  const schema = scratchName('pimacore_t')
  await client.query(`create schema "${schema}"`)
  await client.query(`set search_path to "${schema}"`)
  return {
    engine: 'postgres',
    executor: pgExecutor(client as unknown as PgLikeClient),
    pool,
    schema,
    transactions: {
      transaction: (run) =>
        pgPoolTransactions(pool).transaction(async (tx) => {
          await tx.execute(`set local search_path to "${schema}"`)
          return run(tx)
        }),
    },
    async inTransaction(work) {
      const own = await pool.connect()
      try {
        const executor = pgExecutor(own as unknown as PgLikeClient)
        return await transactionally(executor, 'begin', async (tx) => {
          await tx.execute(`set local search_path to "${schema}"`)
          return work(tx)
        })
      } finally {
        own.release()
      }
    },
    async close() {
      await client.query(`drop schema "${schema}" cascade`).catch(() => undefined)
      client.release()
      await pool.end()
    },
  }
}

export interface MysqlTestDatabase extends TestDatabase {
  /** The scratch database name, for clients that open their own connections. */
  readonly database: string
}

/** A scratch database on the MySQL at `url`, dropped on close. */
export async function openMysql(url: string): Promise<MysqlTestDatabase> {
  const parsed = new URL(url)
  const base = {
    host: parsed.hostname,
    port: parsed.port === '' ? 3306 : Number.parseInt(parsed.port, 10),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    // Local/CI MySQL without TLS uses caching_sha2_password; retrieving the
    // server key is acceptable only because this harness never leaves the
    // local network. Production hosts configure TLS on their own pools.
    allowPublicKeyRetrieval: true,
  }
  const mysql = await import('mysql2/promise')
  const admin = await mysql.createConnection(base)
  const database = scratchName('pimacore_t')
  await admin.query(`create database \`${database}\``)
  const connection = await mysql.createConnection({ ...base, database })
  const pool = mysql.createPool({ ...base, database, connectionLimit: 16 })
  return {
    engine: 'mysql',
    database,
    executor: mysqlExecutor(connection as unknown as Mysql2LikeConnection),
    transactions: mysqlPoolTransactions(
      pool as unknown as Parameters<typeof mysqlPoolTransactions>[0],
    ),
    async inTransaction(work) {
      const own = await pool.getConnection()
      try {
        const executor = mysqlExecutor(own as unknown as Mysql2LikeConnection)
        return await transactionally(executor, 'start transaction', work)
      } finally {
        own.release()
      }
    },
    async close() {
      await pool.end().catch(() => undefined)
      await connection.end().catch(() => undefined)
      await admin.query(`drop database \`${database}\``).catch(() => undefined)
      await admin.end().catch(() => undefined)
    },
  }
}

export interface BootOptions<M extends readonly ModuleManifest[]> {
  readonly db: TestDatabase
  readonly modules: M
  readonly config?: ErpConfigInput
  readonly clock?: Clock
  readonly tenancy?: CreateErpOptions<M>['tenancy']
  readonly transactions?: TransactionRunner
  readonly outsideTransaction?: 'allow' | 'refuse'
}

/**
 * Migrate the kernel tables and the modules (for `config.profile`), then
 * create the kernel with the real outbox and sequence ports. Callers pass
 * every module, including `audit()`, so this package depends on no module.
 */
export async function bootErp<const M extends readonly ModuleManifest[]>(
  options: BootOptions<M>,
): Promise<Erp<M>> {
  const { db, modules } = options
  await runMigrations(
    db.executor,
    db.engine,
    [...kernelMigrations(), ...migrationsFromModules(sortModules(modules))],
    { guards: (options.config?.profile ?? 'full') !== 'guardless' },
  )
  return createErp({
    db: db.executor,
    modules,
    clock: options.clock ?? systemClock,
    outbox: createOutboxPort(db.engine),
    sequences: createSequencePort(),
    ...(options.config === undefined ? {} : { config: options.config }),
    ...(options.tenancy === undefined ? {} : { tenancy: options.tenancy }),
    ...(options.transactions === undefined ? {} : { transactions: options.transactions }),
    ...(options.outsideTransaction === undefined
      ? {}
      : { outsideTransaction: options.outsideTransaction }),
  })
}
