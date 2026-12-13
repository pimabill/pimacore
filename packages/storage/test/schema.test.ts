import { describe, expect, it } from 'vitest'
import { sql } from '../src/index'
import { stepSql } from '../src/migrations'
import { col, createIndexSql, createTableSql, table, tableMigrations } from '../src/schema'

const account = table('ledger_account', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('code').notNull())
  t.column(col.text('name').notNull())
  t.column(col.text('parent_id'))
  t.column(col.bool('is_postable').notNull().default(true))
  t.column(col.bigint('balance_minor'))
  t.column(col.timestamp('created_at').notNull())
  t.column(col.blob('digest'))
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_account_code', ['tenant_id', 'code'])
  t.index('ix_account_parent', ['tenant_id', 'parent_id'])
  t.foreignKey(['tenant_id', 'parent_id'], 'ledger_account', ['tenant_id', 'id'])
  t.check(sql`${sql.id('balance_minor')} <> 0 or ${sql.id('code')} <> ''`)
})

describe('schema DSL compilation (via Kysely schema builder)', () => {
  it('compiles postgres with native types and quoted identifiers', () => {
    const compiled = createTableSql(account, 'postgres')
    expect(compiled).toContain('create table if not exists "ledger_account"')
    expect(compiled).toContain('bigint')
    expect(compiled).toContain('boolean')
    expect(compiled).toContain('bytea')
    expect(compiled).toContain('default true')
    expect(compiled).toContain(
      'foreign key ("tenant_id", "parent_id") references "ledger_account" ("tenant_id", "id")',
    )
  })

  it('compiles mysql with varchar keys, datetime(6) and backticks', () => {
    const compiled = createTableSql(account, 'mysql')
    expect(compiled).toContain('`ledger_account`')
    expect(compiled).toContain('varchar(191)')
    expect(compiled).toContain('datetime(6)')
    expect(compiled).toContain('tinyint(1)')
    expect(compiled).toContain('`is_postable` in (0, 1)')
    expect(compiled).toContain('default 1')
  })

  it('compiles sqlite with integer booleans and text timestamps', () => {
    const compiled = createTableSql(account, 'sqlite')
    expect(compiled).toContain('integer')
    expect(compiled).toContain('"created_at" text')
  })

  it('omits foreign keys and checks in the guardless profile', () => {
    const guarded = createTableSql(account, 'sqlite')
    const guardless = createTableSql(account, 'sqlite', { guards: false })
    expect(guarded).toContain('foreign key')
    expect(guardless).not.toContain('foreign key')
    expect(guardless).not.toContain('check (')
  })

  it('compiles indexes per dialect, with if-not-exists off mysql', () => {
    const [unique] = account.uniques
    if (unique === undefined) throw new Error('expected one unique index')
    expect(createIndexSql(account, unique, 'postgres')).toContain(
      'create unique index if not exists "uq_account_code"',
    )
    expect(createIndexSql(account, unique, 'sqlite')).toContain(
      'create unique index if not exists "uq_account_code"',
    )
    expect(createIndexSql(account, unique, 'mysql')).toContain(
      'create unique index `uq_account_code`',
    )
    expect(createIndexSql(account, unique, 'mysql')).not.toContain('if not exists')
  })

  it('applies mysql prefix lengths only on mysql', () => {
    const payload = table('payload', (t) => {
      t.column(col.text('tenant_id').notNull())
      t.column(col.longtext('body').notNull())
      t.primaryKey('tenant_id', 'body')
      t.index('ix_body', ['tenant_id', 'body'], { prefix: { body: 32 } })
    })
    const [index] = payload.indexes
    if (index === undefined) throw new Error('expected one index')
    expect(createIndexSql(payload, index, 'mysql')).toContain('`body`(32)')
    expect(createIndexSql(payload, index, 'postgres')).toContain('"body"')
    expect(createIndexSql(payload, index, 'postgres')).not.toContain('(32)')
  })

  it('qualifies schema-placement DDL', () => {
    const compiled = createTableSql(account, 'postgres', { schema: 'app' })
    expect(compiled).toContain('create table if not exists "app"."ledger_account"')
    expect(compiled).toContain('references "app"."ledger_account"')
  })

  it('produces migration steps compiled per dialect and profile from one definition', () => {
    const steps = tableMigrations(account)
    expect(steps.map((s) => s.id)).toEqual([
      'ledger_account.create',
      'ledger_account.unique.uq_account_code',
      'ledger_account.index.ix_account_parent',
    ])
    const create = steps[0]
    if (create === undefined) throw new Error('missing create step')
    expect(stepSql(create, 'postgres', 'up')).toContain('boolean')
    expect(stepSql(create, 'mysql', 'up')).toContain('varchar(191)')
    expect(stepSql(create, 'sqlite', 'up')).toContain('if not exists')
    expect(stepSql(create, 'postgres', 'down')).toContain('drop table if exists')
    // Guards are a property of the profile chosen at migrate time, not of the manifest.
    expect(stepSql(create, 'postgres', 'up', { guards: true })).toContain('check (')
    expect(stepSql(create, 'postgres', 'up', { guards: false })).not.toContain('check (')
  })

  it('rejects duplicate columns, unknown key columns and missing primary keys', () => {
    expect(() =>
      table('nope', (t) => {
        t.column(col.text('id'))
        t.column(col.text('id'))
        t.primaryKey('id')
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() =>
      table('nope', (t) => {
        t.column(col.text('id'))
        t.primaryKey('missing')
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() =>
      table('nope', (t) => {
        t.column(col.text('id'))
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
  })
})
