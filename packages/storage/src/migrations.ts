import { createHash } from 'node:crypto'
import {
  type Clock,
  type DialectKind,
  ErpError,
  knownErrorCodes,
  type MigrationCompileOptions,
  type MigrationStep,
  type ModuleManifest,
  type SqlExecutor,
  systemClock,
} from '@pimacore/core'
import { capabilitiesFor, dialectKindOf, type Engine } from './capabilities'
import { isAlreadyExistsError } from './errors'
import { createKysely } from './kysely-dialect'
import { col, createTableSql, type TableDef, table } from './schema'

/**
 * The migration runner. Applied steps are tracked per physical database in
 * `pimacore_migrations` with a checksum of the SQL that ran, so editing an
 * applied migration is detected instead of silently diverging. Every step
 * is a single resumable statement (compiled by Kysely's schema builder):
 * on engines that auto-commit DDL (MySQL), a crash between the DDL and the
 * version row re-runs the step, and "already exists" outcomes are success.
 *
 * The runner never owns a transaction. Wrap the executor in your own
 * transaction on PostgreSQL/SQLite if you want all-or-nothing migrations.
 */

export const MIGRATIONS_TABLE: TableDef = table('pimacore_migrations', (t) => {
  t.column(col.text('id').notNull())
  t.column(col.text('checksum').notNull())
  t.column(col.timestamp('applied_at').notNull())
  t.primaryKey('id')
  t.tenantScoped(false)
})

export interface MigrationRow {
  id: string
  checksum: string
  applied_at: string
}

export interface MigrationsDatabase {
  pimacore_migrations: MigrationRow
}

export interface MigrationOptions {
  readonly schema?: string
  readonly clock?: Clock
  /**
   * False compiles schema-DSL steps for the guardless profile (no foreign
   * keys or checks). Derive it from `config.profile`; the umbrella does.
   * A database keeps the profile it was first migrated with.
   */
  readonly guards?: boolean
}

export interface MigrationReport {
  readonly applied: readonly string[]
  readonly skipped: readonly string[]
}

const FULL_PROFILE: MigrationCompileOptions = { guards: true }

/** The SQL a step runs on a dialect and profile: compiled, per-dialect override, else default. */
export function stepSql(
  step: MigrationStep,
  kind: DialectKind,
  direction: 'up' | 'down',
  options: MigrationCompileOptions = FULL_PROFILE,
): string | undefined {
  if (step.compile !== undefined) {
    const compiled = step.compile(kind, options)
    return direction === 'up' ? compiled.up : compiled.down
  }
  if (direction === 'up') return step.upByDialect?.[kind] ?? step.up
  return step.downByDialect?.[kind] ?? step.down
}

/** Stable checksum of the SQL a step runs on a dialect and profile. */
export function stepChecksum(
  step: MigrationStep,
  kind: DialectKind,
  options: MigrationCompileOptions = FULL_PROFILE,
): string {
  // The schema only qualifies names: the same step in another schema is the same step.
  const sqlText = stepSql(step, kind, 'up', { guards: options.guards }) ?? ''
  return createHash('sha256').update(`${step.id}\n${sqlText}`, 'utf8').digest('hex')
}

/** A raw SQL step cannot be qualified, so it would run in the default schema. */
function assertPlaceable(step: MigrationStep, schema: string | undefined): void {
  if (schema === undefined || step.compile !== undefined) return
  throw migrationFailed(
    `Migration ${step.id} is raw SQL and cannot be placed in schema ${schema}.`,
    'Define the step with compile (tableMigrations, or compile(kind, { schema })) so it can be qualified with the schema.',
    { step: step.id, schema },
  )
}

function migrationFailed(
  message: string,
  fix: string,
  details?: Record<string, unknown>,
): ErpError {
  return new ErpError({
    code: knownErrorCodes.MIGRATION_FAILED,
    message,
    fix,
    ...(details === undefined ? {} : { details }),
  })
}

async function ensureVersionTable(
  executor: SqlExecutor,
  engine: Engine,
  schema: string | undefined,
): Promise<void> {
  const ddl = createTableSql(MIGRATIONS_TABLE, engine, {
    ...(schema === undefined ? {} : { schema }),
  })
  try {
    await executor.execute(ddl)
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error
  }
}

async function readApplied(
  executor: SqlExecutor,
  engine: Engine,
  schema: string | undefined,
): Promise<Map<string, string>> {
  const db = createKysely<MigrationsDatabase>(executor, engine, schema)
  const rows = await db.selectFrom('pimacore_migrations').select(['id', 'checksum']).execute()
  return new Map(rows.map((row) => [row.id, row.checksum]))
}

function checkCapabilities(step: MigrationStep, engine: Engine): void {
  if (step.requires === undefined) return
  const capabilities = capabilitiesFor(engine)
  for (const required of step.requires) {
    if (!capabilities[required]) {
      throw migrationFailed(
        `Migration ${step.id} requires capability ${required}, which ${engine} does not declare.`,
        'Use an engine with the capability, or split the step behind a capability gate.',
        { step: step.id, capability: required, engine },
      )
    }
  }
}

async function runOne(executor: SqlExecutor, sqlText: string, stepId: string): Promise<void> {
  try {
    await executor.execute(sqlText)
  } catch (error) {
    if (isAlreadyExistsError(error)) return
    throw migrationFailed(
      `Migration step ${stepId} failed: ${error instanceof Error ? error.message : String(error)}`,
      'Fix the statement and re-run; applied steps are recorded and will be skipped.',
      { step: stepId },
    )
  }
}

/** Apply every pending step, in order. Safe to re-run after any failure. */
export async function runMigrations(
  executor: SqlExecutor,
  engine: Engine,
  steps: readonly MigrationStep[],
  options: MigrationOptions = {},
): Promise<MigrationReport> {
  const kind = dialectKindOf(engine)
  const clock = options.clock ?? systemClock
  const profile: MigrationCompileOptions = {
    guards: options.guards ?? true,
    ...(options.schema === undefined ? {} : { schema: options.schema }),
  }
  await ensureVersionTable(executor, engine, options.schema)
  const applied = await readApplied(executor, engine, options.schema)
  const db = createKysely<MigrationsDatabase>(executor, engine, options.schema)

  const appliedNow: string[] = []
  const skipped: string[] = []

  for (const step of steps) {
    const checksum = stepChecksum(step, kind, profile)
    const existing = applied.get(step.id)
    if (existing !== undefined) {
      if (existing !== checksum) {
        throw new ErpError({
          code: knownErrorCodes.MIGRATION_CHECKSUM_MISMATCH,
          message: `Migration ${step.id} was already applied with different SQL.`,
          fix: 'Never edit an applied migration. Add a new step that undoes or supersedes it.',
          details: { step: step.id, appliedChecksum: existing, currentChecksum: checksum },
        })
      }
      skipped.push(step.id)
      continue
    }
    checkCapabilities(step, engine)
    assertPlaceable(step, options.schema)
    const sqlText = stepSql(step, kind, 'up', profile)
    if (sqlText === undefined) {
      throw migrationFailed(
        `Migration ${step.id} has no SQL for dialect ${kind}.`,
        'Provide up or upByDialect for every supported dialect.',
        { step: step.id },
      )
    }
    await runOne(executor, sqlText, step.id)
    await db
      .insertInto('pimacore_migrations')
      .values({ id: step.id, checksum, applied_at: clock.now().toISOString() })
      .execute()
    appliedNow.push(step.id)
  }
  return { applied: appliedNow, skipped }
}

/** Roll back every applied step in reverse order. Irreversible steps abort the rollback. */
export async function rollbackMigrations(
  executor: SqlExecutor,
  engine: Engine,
  steps: readonly MigrationStep[],
  options: MigrationOptions = {},
): Promise<MigrationReport> {
  const kind = dialectKindOf(engine)
  const profile: MigrationCompileOptions = {
    guards: options.guards ?? true,
    ...(options.schema === undefined ? {} : { schema: options.schema }),
  }
  await ensureVersionTable(executor, engine, options.schema)
  const applied = await readApplied(executor, engine, options.schema)
  const db = createKysely<MigrationsDatabase>(executor, engine, options.schema)

  const rolledBack: string[] = []
  const notRolledBack: string[] = []
  const rollingBack = new Set(steps.filter((step) => applied.has(step.id)).map((step) => step.id))
  for (const step of [...steps].reverse()) {
    if (!applied.has(step.id)) continue
    if (step.droppedWith !== undefined && rollingBack.has(step.droppedWith)) {
      // Removed by that step's own rollback (an index goes with its table).
      await db.deleteFrom('pimacore_migrations').where('id', '=', step.id).execute()
      rolledBack.push(step.id)
      continue
    }
    assertPlaceable(step, options.schema)
    const sqlText = stepSql(step, kind, 'down', profile)
    if (sqlText === undefined) {
      throw migrationFailed(
        `Migration ${step.id} is irreversible${step.irreversibleReason ? `: ${step.irreversibleReason}` : ''}.`,
        'Restore from backup, or write a compensating migration step.',
        { step: step.id },
      )
    }
    await runOne(executor, sqlText, step.id)
    await db.deleteFrom('pimacore_migrations').where('id', '=', step.id).execute()
    rolledBack.push(step.id)
  }
  for (const id of applied.keys()) {
    if (!steps.some((step) => step.id === id)) notRolledBack.push(id)
  }
  return { applied: rolledBack, skipped: notRolledBack }
}

/** Flatten module manifests (already dependency-sorted) into a step list. */
export function migrationsFromModules(
  modules: readonly ModuleManifest[],
): readonly MigrationStep[] {
  return modules.flatMap((module) => module.migrations ?? [])
}
