/**
 * Driver-error classification. Adapters surface different error shapes
 * (`pg` codes, `mysql2` errnos, SQLite messages); the kernel only needs to
 * recognise two situations portably: a unique-key collision (idempotency
 * races) and "already exists" (resumable DDL).
 */

import {
  abortsTransactionOnError,
  type DialectKind,
  type SqlExecutor,
  withSavepoint,
} from '@pimacore/core'

interface DriverErrorShape {
  code?: unknown
  errno?: unknown
  message?: unknown
}

function shape(error: unknown): DriverErrorShape {
  if (typeof error !== 'object' || error === null) return {}
  return error as DriverErrorShape
}

/** True when the error is a unique-constraint violation on any engine. */
export function isUniqueViolation(error: unknown): boolean {
  const { code, errno, message } = shape(error)
  if (code === '23505') return true // postgres unique_violation
  if (code === 'ER_DUP_ENTRY' || errno === 1062) return true // mysql
  const text = typeof message === 'string' ? message : ''
  return (
    text.includes('UNIQUE constraint failed') ||
    text.includes('duplicate key value violates unique constraint') ||
    text.includes('Duplicate entry')
  )
}

/** True when DDL failed only because the object already exists (resume-safe). */
export function isAlreadyExistsError(error: unknown): boolean {
  const { code, errno, message } = shape(error)
  if (code === '42P07' || code === '42710') return true // postgres table/index exists
  if (code === 'ER_TABLE_EXISTS_ERROR' || code === 'ER_DUP_KEYNAME') return true // mysql
  if (errno === 1050 || errno === 1061) return true
  const text = typeof message === 'string' ? message : ''
  return text.includes('already exists') || text.includes('Duplicate key name')
}

/**
 * Run a speculative insert, tolerating a unique-violation outcome. Returns
 * false when the insert collided, true when it succeeded; other errors are
 * rethrown.
 *
 * PostgreSQL aborts the whole transaction on any statement error, so there
 * the insert runs under a savepoint and a collision rolls back to it,
 * leaving the transaction usable. MySQL and SQLite keep the transaction
 * usable after a statement error and need no savepoint.
 */
export async function insertToleratingUnique(
  executor: SqlExecutor,
  dialect: DialectKind | undefined,
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    if (abortsTransactionOnError(dialect)) await withSavepoint(executor, run)
    else await run()
    return true
  } catch (error) {
    if (isUniqueViolation(error)) return false
    throw error
  }
}
