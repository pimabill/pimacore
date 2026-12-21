import type { DialectKind, SqlExecutor, TransactionRunner } from '@pimacore/core'
import {
  type Mysql2LikeConnection,
  mysqlExecutor,
  type NodeSqliteLikeDatabase,
  nodeSqliteExecutor,
  type PgLikeClient,
  type PrismaLikeClient,
  pgExecutor,
  prismaExecutor,
  type SqliteLikeDatabase,
  sqliteExecutor,
} from './executors'

/**
 * Ready `TransactionRunner`s for the clients the executors wrap. Pass one to
 * `createErp({ transactions })` and every command called outside your own
 * transaction runs in one of its own: committed when it succeeds, rolled back
 * when it throws. Connections are released on every path.
 */

/** Runs `work` after every earlier call on the same single connection has finished. */
function serialQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work, work)
    tail = result.catch(() => undefined)
    return result
  }
}

/**
 * BEGIN, run, COMMIT; on any failure ROLLBACK and rethrow the original error.
 * A failed ROLLBACK is reported through `onBrokenRollback` so the caller can
 * drop a connection whose state is unknown.
 */
async function inTransaction<T>(
  executor: SqlExecutor,
  begin: string,
  run: (executor: SqlExecutor) => Promise<T>,
  onBrokenRollback: (error: unknown) => void,
): Promise<T> {
  await executor.execute(begin)
  let result: T
  try {
    result = await run(executor)
    await executor.execute('commit')
  } catch (error) {
    try {
      await executor.execute('rollback')
    } catch (rollbackError) {
      onBrokenRollback(rollbackError)
    }
    throw error
  }
  return result
}

/** A `pg.Pool`: one connection is checked out per transaction. */
export interface PgLikePool {
  connect(): Promise<PgLikeClient & { release(error?: Error | boolean): void }>
}

/** `pg.Pool`: BEGIN / COMMIT / ROLLBACK on one checked-out connection, then release it. */
export function pgPoolTransactions(pool: PgLikePool): TransactionRunner {
  return {
    async transaction<T>(run: (executor: SqlExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      let broken = false
      try {
        return await inTransaction(pgExecutor(client), 'begin', run, () => {
          broken = true
        })
      } finally {
        // A connection that could not roll back is destroyed, not reused.
        client.release(broken)
      }
    },
  }
}

/**
 * One `pg.Client` (or a `PoolClient` you hold): BEGIN / COMMIT / ROLLBACK on
 * it. Transactions run one after the other, since a connection holds one.
 * The client stays yours: it is never connected or closed here.
 */
export function pgClientTransactions(client: PgLikeClient): TransactionRunner {
  const serial = serialQueue()
  const executor = pgExecutor(client)
  return {
    transaction: (run) =>
      serial(() =>
        inTransaction(executor, 'begin', run, () => {
          // The caller owns the client; the next BEGIN will report its state.
        }),
      ),
  }
}

/** A `mysql2/promise` pool. */
export interface Mysql2LikePool {
  getConnection(): Promise<
    Mysql2LikeConnection & {
      beginTransaction(): Promise<unknown>
      commit(): Promise<unknown>
      rollback(): Promise<unknown>
      release(): void
      destroy?(): void
    }
  >
}

/** `mysql2/promise` pool: `getConnection` + `beginTransaction`, released on every path. */
export function mysqlPoolTransactions(pool: Mysql2LikePool): TransactionRunner {
  return {
    async transaction<T>(run: (executor: SqlExecutor) => Promise<T>): Promise<T> {
      const connection = await pool.getConnection()
      let broken = false
      try {
        await connection.beginTransaction()
        let result: T
        try {
          result = await run(mysqlExecutor(connection))
          await connection.commit()
        } catch (error) {
          try {
            await connection.rollback()
          } catch {
            broken = true
          }
          throw error
        }
        return result
      } finally {
        if (broken && connection.destroy !== undefined) connection.destroy()
        else connection.release()
      }
    },
  }
}

/** `better-sqlite3`, `bun:sqlite` or `node:sqlite`; see `sqliteExecutor` for bigint settings. */
export function sqliteTransactions(database: SqliteLikeDatabase): TransactionRunner {
  const serial = serialQueue()
  const executor = sqliteExecutor(database)
  return {
    transaction: (run) =>
      serial(() =>
        inTransaction(executor, 'begin immediate', run, () => {
          // SQLite rolls an open transaction back when the connection closes.
        }),
      ),
  }
}

/** `node:sqlite`; the same as `sqliteTransactions`, reading INTEGER as bigint. */
export function nodeSqliteTransactions(database: NodeSqliteLikeDatabase): TransactionRunner {
  const serial = serialQueue()
  const executor = nodeSqliteExecutor(database)
  return {
    transaction: (run) =>
      serial(() =>
        inTransaction(executor, 'begin immediate', run, () => {
          // SQLite rolls an open transaction back when the connection closes.
        }),
      ),
  }
}

/** A Prisma client with interactive transactions. */
export interface PrismaLikeTransactionClient {
  $transaction<T>(run: (tx: PrismaLikeClient) => Promise<T>): Promise<T>
}

/** Prisma: an interactive `$transaction`, which Prisma commits or rolls back itself. */
export function prismaTransactions(
  client: PrismaLikeTransactionClient,
  dialect: DialectKind,
): TransactionRunner {
  return {
    transaction: (run) => client.$transaction((tx) => run(prismaExecutor(tx, dialect))),
  }
}
