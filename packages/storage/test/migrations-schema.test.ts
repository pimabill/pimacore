import { describe, expect, it } from 'vitest'
import { nodeSqliteExecutor } from '../src/executors'
import { runMigrations, stepChecksum, stepSql } from '../src/migrations'
import { col, table, tableMigrations } from '../src/schema'

const widget = table('widget', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('name').notNull())
  t.primaryKey('tenant_id', 'id')
  t.index('ix_widget_name', ['tenant_id', 'name'])
})

/** SQLite qualifies names with an attached database, which stands in for a schema. */
async function attached() {
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(':memory:')
  database.exec("attach database ':memory:' as core")
  const executor = nodeSqliteExecutor(database)
  const names = async (where: 'main' | 'core') =>
    (
      await executor.query<{ name: string }>(
        `select name from ${where}.sqlite_master where type in ('table', 'index') and name not like 'sqlite_%' order by name`,
      )
    ).map((row) => row.name)
  return { executor, names }
}

describe('migrations into a named schema', () => {
  it('creates every table and index of a step in the schema, not the default one', async () => {
    const { executor, names } = await attached()
    const report = await runMigrations(executor, 'sqlite', tableMigrations(widget), {
      schema: 'core',
    })
    expect(report.applied).toEqual(['widget.create', 'widget.index.ix_widget_name'])
    expect(await names('core')).toEqual(['ix_widget_name', 'pimacore_migrations', 'widget'])
    expect(await names('main')).toEqual([])
    // Re-running in the same schema is a no-op.
    expect(
      (await runMigrations(executor, 'sqlite', tableMigrations(widget), { schema: 'core' }))
        .applied,
    ).toEqual([])
  })

  it('keeps checksums independent of the schema', () => {
    const [create] = tableMigrations(widget)
    if (create === undefined) throw new Error('no create step')
    expect(stepSql(create, 'postgres', 'up', { guards: true, schema: 'core' })).toContain(
      '"core"."widget"',
    )
    expect(stepChecksum(create, 'postgres', { guards: true, schema: 'core' })).toBe(
      stepChecksum(create, 'postgres', { guards: true }),
    )
  })

  it('refuses a raw SQL step it cannot place in the schema', async () => {
    const { executor, names } = await attached()
    await expect(
      runMigrations(
        executor,
        'sqlite',
        [{ id: 'raw', up: 'create table raw_t (id text primary key)' }],
        {
          schema: 'core',
        },
      ),
    ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' })
    expect(await names('main')).toEqual([])
  })
})
