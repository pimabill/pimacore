import { invalidInput, type SqlExecutor } from '@pimacore/core'

/**
 * Structural adapters. None of these import a driver, so a host can pass a
 * client it already owns and the kit never claims the connection.
 */

export interface PgLikeClient {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }>
}

/** `pg.PoolClient`, `pg.Client`, or Prisma's pg driver adapter handle. */
export function pgExecutor(client: PgLikeClient): SqlExecutor {
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const result = await client.query(sql, params)
      return result.rows as T[]
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      const result = await client.query(sql, params)
      return { affected: result.rowCount ?? 0 }
    },
  }
}

export interface Mysql2LikeConnection {
  execute(sql: string, values?: readonly unknown[]): Promise<[unknown, unknown]>
  /** Text protocol; used only for statements the prepared protocol refuses. */
  query(sql: string): Promise<[unknown, unknown]>
}

/**
 * MySQL refuses transaction control (SAVEPOINT, START TRANSACTION, ...) in
 * the prepared-statement protocol, and the kernel runs every command in a
 * savepoint. These parameterless statements go over the text
 * protocol instead; everything else stays prepared.
 */
const MYSQL_TEXT_PROTOCOL =
  /^\s*(savepoint|release\s+savepoint|rollback|commit|start\s+transaction|begin|xa)\b/i

/** `mysql2` connection or pool connection. */
export function mysqlExecutor(connection: Mysql2LikeConnection): SqlExecutor {
  return {
    dialect: 'mysql',
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const [rows] = await connection.execute(sql, params)
      if (!Array.isArray(rows)) {
        throw invalidInput('Expected rows from mysql2, received a result header.', { sql })
      }
      return rows as T[]
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      const [result] =
        params.length === 0 && MYSQL_TEXT_PROTOCOL.test(sql)
          ? await connection.query(sql)
          : await connection.execute(sql, params)
      const affected = (result as { affectedRows?: number } | null)?.affectedRows
      return { affected: affected ?? 0 }
    },
  }
}

export interface SqliteLikeStatement {
  all(...params: unknown[]): unknown[]
  /** `changes` is a bigint under `better-sqlite3` safe-integer mode and `node:sqlite` read-bigints. */
  run(...params: unknown[]): { changes: number | bigint }
}

export interface SqliteLikeDatabase {
  prepare(sql: string): SqliteLikeStatement
}

/**
 * `better-sqlite3` or `node:sqlite`. Call `db.defaultSafeIntegers(true)` (or
 * the per-statement equivalent) so INTEGER stays bigint, not number.
 */
export function sqliteExecutor(database: SqliteLikeDatabase): SqlExecutor {
  return {
    dialect: 'sqlite',
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      return database.prepare(sql).all(...params) as T[]
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      const result = database.prepare(sql).run(...params)
      return { affected: Number(result.changes) }
    },
  }
}

export interface NodeSqliteLikeStatement {
  all(...params: unknown[]): unknown[]
  run(...params: unknown[]): { changes: number | bigint }
  /** Present on `node:sqlite` statements; keeps INTEGER columns as bigint. */
  setReadBigInts?: (enabled: boolean) => unknown
}

export interface NodeSqliteLikeDatabase {
  prepare(sql: string): NodeSqliteLikeStatement
}

/**
 * `node:sqlite` (built into Node ≥ 22.13). Identical to `sqliteExecutor`
 * plus `setReadBigInts(true)` so BIGINT columns read back as bigint instead
 * of a lossy number. Use a host-supplied `DatabaseSync` instance — the kit
 * never opens files itself.
 */
export function nodeSqliteExecutor(database: NodeSqliteLikeDatabase): SqlExecutor {
  const prepare = (sql: string): NodeSqliteLikeStatement => {
    const statement = database.prepare(sql)
    statement.setReadBigInts?.(true)
    return statement
  }
  return {
    dialect: 'sqlite',
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      return prepare(sql).all(...params) as T[]
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      const result = prepare(sql).run(...params)
      return { affected: Number(result.changes) }
    },
  }
}
