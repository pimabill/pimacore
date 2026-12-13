import { type Ctx, inSchema, type SqlExecutor, systemActor } from '@pimacore/core'
import {
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import {
  approvals,
  createErp,
  documents,
  kernelMigrations,
  ledger,
  migrationsFromModules,
  parties,
  payments,
  rollbackMigrations,
  settings,
  sortModules,
} from '../src/index'

const ctx: Ctx = {
  tenantId: 't_schema',
  actor: systemActor,
  permissions: new Set(['ledger.read', 'ledger.account.write', 'parties.write', 'parties.read']),
}

const modules = () => [ledger(), parties(), settings(), approvals(), documents(), payments()]

/** Every user table, schema-qualified on the engine's catalog. */
async function tablesIn(db: TestDatabase, schema: string | null): Promise<string[]> {
  const rows = await (db.engine === 'sqlite'
    ? db.executor.query<{ name: string }>(
        `select name from ${schema ?? 'main'}.sqlite_master where type = 'table' and name not like 'sqlite_%'`,
      )
    : db.engine === 'postgres'
      ? db.executor.query<{ name: string }>(
          'select table_name as name from information_schema.tables where table_schema = $1',
          [schema ?? (db as { schema?: string }).schema],
        )
      : db.executor.query<{ name: string }>(
          `select table_name as name from information_schema.tables where table_schema = ${schema === null ? 'database()' : '?'}`,
          schema === null ? [] : [schema],
        ))
  return rows.map((row) => row.name).sort()
}

async function exercise(db: TestDatabase, schema: string, create: string, drop: string) {
  try {
    await db.executor.execute(create)
    const executor: SqlExecutor = db.executor
    const erp = await createErp({
      db: executor,
      modules: modules(),
      tenancy: inSchema(executor, schema),
    })
    const report = await erp.migrate(schema)
    expect(report.applied).toContain('ledger_currency.seed')

    // Nothing landed in the default schema; everything is in the named one.
    expect(await tablesIn(db, null)).toEqual([])
    const placed = await tablesIn(db, schema)
    expect(placed).toContain('ledger_account')
    expect(placed).toContain('pimacore_migrations')

    // Reads and writes, including the seeded currencies, go to the schema.
    const cash = await erp.ledger.createAccount(ctx, {
      code: '1000',
      name: 'Cash',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'KES',
    })
    expect(cash.currency).toBe('KES')
    const wanjiru = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'Wanjiru',
      roles: ['customer'],
    })
    expect(await erp.parties.list(ctx)).toHaveLength(1)

    // Tenants share the schema's tables and stay isolated by tenant_id.
    const other: Ctx = { ...ctx, tenantId: 't_other' }
    expect(await erp.parties.list(other)).toEqual([])
    await expect(erp.parties.get(other, wanjiru.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await erp.parties.create(other, { kind: 'person', displayName: 'Okello', roles: ['customer'] })
    expect((await erp.parties.list(ctx)).map((party) => party.displayName)).toEqual(['Wanjiru'])
    expect((await erp.parties.list(other)).map((party) => party.displayName)).toEqual(['Okello'])

    // Rolling back removes every table and index it created.
    const rolled = await rollbackMigrations(
      db.executor,
      db.engine,
      [...kernelMigrations(), ...migrationsFromModules(sortModules([...erp.modules]))],
      { schema },
    )
    expect(rolled.applied.length).toBeGreaterThan(0)
    expect((await tablesIn(db, schema)).filter((name) => name !== 'pimacore_migrations')).toEqual(
      [],
    )
  } finally {
    await db.executor.execute(drop).catch(() => undefined)
    await db.close()
  }
}

describe('schema placement', () => {
  it('migrates, runs and rolls back in an attached database on SQLite', async () => {
    await exercise(
      openSqlite(),
      'core',
      "attach database ':memory:' as core",
      'detach database core',
    )
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'does the same in a schema on PostgreSQL',
    async () => {
      if (engineUrls.postgres === undefined) return
      const db = await openPostgres(engineUrls.postgres)
      const schema = `${db.schema}_core`
      await exercise(db, schema, `create schema "${schema}"`, `drop schema "${schema}" cascade`)
    },
    120_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'does the same in a separate database on MySQL',
    async () => {
      if (engineUrls.mysql === undefined) return
      const db = await openMysql(engineUrls.mysql)
      const schema = `${db.database}_core`
      await exercise(db, schema, `create database \`${schema}\``, `drop database \`${schema}\``)
    },
    120_000,
  )
})
