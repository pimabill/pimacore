import type { DialectKind, SqlExecutor } from './ports'

/**
 * Savepoints: the one way the kit makes a unit of work atomic without owning
 * the transaction. `SAVEPOINT`, `ROLLBACK TO SAVEPOINT` and `RELEASE
 * SAVEPOINT` are spelled the same on PostgreSQL, MySQL and SQLite.
 *
 * Behaviour outside a host transaction differs per engine and is handled:
 * - PostgreSQL rejects SAVEPOINT (25P01). Each statement is then its own
 *   transaction, so the work runs plainly.
 * - SQLite treats an outermost SAVEPOINT as BEGIN and its RELEASE as COMMIT,
 *   so the work is still atomic.
 * - MySQL accepts SAVEPOINT but autocommit discards it at once. A later
 *   RELEASE/ROLLBACK TO reports "does not exist" (1305), which is tolerated.
 */

interface DriverErrorShape {
  readonly code?: unknown
  readonly errno?: unknown
  readonly message?: unknown
}

function shape(error: unknown): DriverErrorShape {
  return typeof error === 'object' && error !== null ? (error as DriverErrorShape) : {}
}

function isNoTransactionBlock(error: unknown): boolean {
  const { code, message } = shape(error)
  return (
    code === '25P01' ||
    (typeof message === 'string' && message.includes('SAVEPOINT can only be used'))
  )
}

function isMissingSavepoint(error: unknown): boolean {
  const { code, errno, message } = shape(error)
  return (
    code === 'ER_SP_DOES_NOT_EXIST' ||
    errno === 1305 ||
    (typeof message === 'string' && /SAVEPOINT \S+ does not exist/i.test(message))
  )
}

let savepointSequence = 0

async function tolerateMissing(executor: SqlExecutor, sql: string): Promise<void> {
  try {
    await executor.execute(sql)
  } catch (error) {
    if (!isMissingSavepoint(error)) throw error
  }
}

/**
 * Run `work` under a savepoint. On success the savepoint is released; on
 * failure everything `work` wrote is rolled back to the savepoint, the
 * transaction stays usable, and the original error is rethrown.
 */
export async function withSavepoint<T>(executor: SqlExecutor, work: () => Promise<T>): Promise<T> {
  savepointSequence += 1
  const name = `pimacore_sp_${savepointSequence}`
  try {
    await executor.execute(`savepoint ${name}`)
  } catch (error) {
    if (isNoTransactionBlock(error)) return work()
    throw error
  }
  let result: T
  try {
    result = await work()
  } catch (error) {
    try {
      await tolerateMissing(executor, `rollback to savepoint ${name}`)
      await tolerateMissing(executor, `release savepoint ${name}`)
    } catch {
      // The original failure matters more than a failed cleanup; the host's
      // transaction is unusable either way and its rollback discards all.
    }
    throw error
  }
  await tolerateMissing(executor, `release savepoint ${name}`)
  return result
}

/**
 * Whether a dialect aborts the whole transaction on any statement error, so
 * a caught error needs a savepoint to keep the transaction usable.
 */
export function abortsTransactionOnError(dialect: DialectKind | undefined): boolean {
  return dialect === 'postgres'
}
