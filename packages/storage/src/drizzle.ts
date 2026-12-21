/**
 * PimaCore over Drizzle ORM: pass the database, or the `tx` of a
 * `db.transaction(async (tx) => ...)` callback, and PimaCore's writes run
 * through Drizzle's own session, in the same transaction as the app's.
 *
 * ```ts
 * import { drizzleExecutor } from '@pimacore/storage/drizzle'
 *
 * await db.transaction(async (tx) => {
 *   await tx.insert(orders).values(order)
 *   await erp.withTx(drizzleExecutor(tx, 'postgres')).documents.issue(ctx, input)
 * })
 * ```
 */
import {
  type DialectKind,
  ErpError,
  knownErrorCodes,
  type SqlExecutor,
  type TransactionRunner,
} from '@pimacore/core'
import { DrizzleQueryError, type SQL, sql } from 'drizzle-orm'

/**
 * The part of a Drizzle database or transaction PimaCore uses. PostgreSQL
 * and MySQL handles have `execute`; SQLite handles have `all` and `run`.
 */
export interface DrizzleLikeDatabase {
  execute?(query: SQL): unknown
  all?(query: SQL): unknown
  run?(query: SQL): unknown
}

/**
 * Rebuild positional SQL (`$1` on PostgreSQL, `?` elsewhere) as a Drizzle
 * `SQL` object with bound parameters. Quoted text is copied as it is, so a
 * `?` inside a string literal or identifier is never taken for a parameter.
 */
export function toDrizzleSql(text: string, params: readonly unknown[], dialect: DialectKind): SQL {
  const chunks: SQL[] = []
  let start = 0
  let next = 0
  let index = 0
  const bind = (at: number, end: number, param: number) => {
    if (param < 0 || param >= params.length) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: `The statement uses parameter ${param + 1}, but ${params.length} were given.`,
        fix: 'Pass one parameter for each placeholder in the statement.',
        details: { parameters: params.length },
      })
    }
    chunks.push(sql.raw(text.slice(start, at)))
    chunks.push(sql`${sql.param(params[param])}`)
    start = end
  }
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"' || char === '`') {
      const close = text.indexOf(char, index + 1)
      index = close === -1 ? text.length : close + 1
      continue
    }
    if (dialect === 'postgres' && char === '$') {
      const match = /^\$(\d+)/.exec(text.slice(index))
      if (match !== null) {
        const end = index + match[0].length
        bind(index, end, Number(match[1]) - 1)
        index = end
        continue
      }
    }
    if (dialect !== 'postgres' && char === '?') {
      bind(index, index + 1, next)
      next += 1
    }
    index += 1
  }
  chunks.push(sql.raw(text.slice(start)))
  return sql.join(chunks)
}

/** Drizzle hides the driver's error, and its code, inside `DrizzleQueryError`. */
async function unwrapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof DrizzleQueryError && error.cause !== undefined) throw error.cause
    throw error
  }
}

function method(
  handle: DrizzleLikeDatabase,
  name: 'execute' | 'all' | 'run',
  dialect: DialectKind,
): (query: SQL) => unknown {
  const fn = handle[name]
  if (typeof fn !== 'function') {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: `This Drizzle handle has no ${name}(), which a ${dialect} database needs.`,
      fix: "Pass the Drizzle database or transaction for the dialect you named: 'postgres', 'mysql' or 'sqlite'.",
      details: { dialect },
    })
  }
  return (query) => fn.call(handle, query)
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function count(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  return 0
}

/** Rows from what `execute` returned: a node-postgres result, a postgres.js list, or a mysql2 pair. */
function rowsOf<T>(result: unknown, dialect: DialectKind): T[] {
  if (dialect === 'mysql') {
    const first: unknown = Array.isArray(result) ? result[0] : result
    if (!Array.isArray(first)) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: 'The statement returned no rows.',
        fix: 'Run statements that return rows with query(), and the others with execute().',
      })
    }
    return first as T[]
  }
  if (Array.isArray(result)) return result as T[]
  const rows = record(result).rows
  return Array.isArray(rows) ? (rows as T[]) : []
}

function affectedOf(result: unknown, dialect: DialectKind): number {
  if (dialect === 'mysql') {
    const header: unknown = Array.isArray(result) ? result[0] : result
    return count(record(header).affectedRows)
  }
  const fields = record(result)
  return count(
    fields.rowCount ?? fields.count ?? fields.affectedRows ?? fields.changes ?? fields.rowsAffected,
  )
}

/**
 * A PimaCore executor over a Drizzle database or transaction. Name the
 * dialect: `'postgres'`, `'mysql'` (also MariaDB) or `'sqlite'`.
 *
 * On SQLite, keep INTEGER as bigint: call `defaultSafeIntegers(true)` on the
 * `better-sqlite3` database before handing it to Drizzle.
 */
export function drizzleExecutor(handle: DrizzleLikeDatabase, dialect: DialectKind): SqlExecutor {
  if (dialect === 'sqlite') {
    const all = method(handle, 'all', dialect)
    const run = method(handle, 'run', dialect)
    return {
      dialect,
      async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
        const rows = await unwrapped(async () => all(toDrizzleSql(text, params, dialect)))
        return rows as T[]
      },
      async execute(text: string, params: readonly unknown[] = []) {
        const result = await unwrapped(async () => run(toDrizzleSql(text, params, dialect)))
        return { affected: affectedOf(result, dialect) }
      },
    }
  }
  const execute = method(handle, 'execute', dialect)
  return {
    dialect,
    async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
      const result = await unwrapped(async () => execute(toDrizzleSql(text, params, dialect)))
      return rowsOf<T>(result, dialect)
    },
    async execute(text: string, params: readonly unknown[] = []) {
      const result = await unwrapped(async () => execute(toDrizzleSql(text, params, dialect)))
      return { affected: affectedOf(result, dialect) }
    },
  }
}

/** A Drizzle database that opens transactions: `db.transaction(async (tx) => ...)`. */
export interface DrizzleLikeTransactionDatabase {
  transaction<T>(run: (tx: DrizzleLikeDatabase) => Promise<T>): Promise<T>
}

/**
 * A runner over `db.transaction`, which Drizzle commits or rolls back itself.
 * Not for `better-sqlite3` through Drizzle, whose `transaction` is synchronous:
 * use `sqliteTransactions(database)` on the raw database there.
 */
export function drizzleTransactions(
  db: DrizzleLikeTransactionDatabase,
  dialect: DialectKind,
): TransactionRunner {
  return {
    transaction: (run) => db.transaction((tx) => run(drizzleExecutor(tx, dialect))),
  }
}
