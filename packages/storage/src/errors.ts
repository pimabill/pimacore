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

/**
 * The error and the errors it wraps. Query builders and ORMs rethrow driver
 * errors as their own, keeping the original as `cause`; the driver's code is
 * on that original.
 */
function chain(error: unknown): unknown[] {
  const errors: unknown[] = []
  let current = error
  while (
    typeof current === 'object' &&
    current !== null &&
    !errors.includes(current) &&
    errors.length < 8
  ) {
    errors.push(current)
    current = (current as { cause?: unknown }).cause
  }
  return errors
}

/** True when the error, or an error it wraps, is a unique-constraint violation on any engine. */
export function isUniqueViolation(error: unknown): boolean {
  return chain(error).some(isUniqueViolationItself)
}

function isUniqueViolationItself(error: unknown): boolean {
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

/** True when DDL failed only because the object already exists (resume-safe), looking through wrappers. */
export function isAlreadyExistsError(error: unknown): boolean {
  return chain(error).some(isAlreadyExistsItself)
}

function isAlreadyExistsItself(error: unknown): boolean {
  const { code, errno, message } = shape(error)
  if (code === '42P07' || code === '42710' || code === '42701') return true // postgres table/index/column exists
  if (code === 'ER_TABLE_EXISTS_ERROR' || code === 'ER_DUP_KEYNAME' || code === 'ER_DUP_FIELDNAME')
    return true // mysql
  if (errno === 1050 || errno === 1061 || errno === 1060) return true
  const text = typeof message === 'string' ? message : ''
  return (
    text.includes('already exists') ||
    text.includes('Duplicate key name') ||
    text.includes('duplicate column name')
  )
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
