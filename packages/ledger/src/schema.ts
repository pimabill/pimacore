import type { DialectKind, MigrationStep } from '@pimacore/core'
import {
  type ColumnDef,
  col,
  compileOnlyKysely,
  type Engine,
  sql,
  type TableDef,
  table,
} from '@pimacore/storage'
import { CURRENCY_SEED } from './currency-seed'

export interface LedgerCurrencyRowShape {
  readonly code: string
  readonly exponent: bigint
  readonly name: string
}

export interface LedgerCurrencyDatabase {
  ledger_currency: LedgerCurrencyRowShape
}

const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const

export const ledgerCurrencyTable: TableDef = table('ledger_currency', (t) => {
  t.column(col.text('code').notNull())
  t.column(col.bigint('exponent').notNull())
  t.column(col.text('name').notNull())
  t.primaryKey('code')
  t.check(sql`${sql.id('exponent')} >= 0`)
  t.tenantScoped(false)
})

export const ledgerAccountTable: TableDef = table('ledger_account', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('code').notNull())
  t.column(col.text('name').notNull())
  t.column(col.text('type').notNull())
  t.column(col.text('normal_balance').notNull())
  t.column(col.text('currency'))
  t.column(col.text('parent_id'))
  t.column(col.bool('is_postable').notNull().default(true))
  t.column(col.text('balance_mode').notNull().default('derived'))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_ledger_account_code', ['tenant_id', 'code'])
  t.index('ix_ledger_account_parent', ['tenant_id', 'parent_id'])
  t.check(
    sql`${sql.id('type')} in (${sql.raw(ACCOUNT_TYPES.map((value) => `'${value}'`).join(', '))})`,
  )
  t.check(sql`${sql.id('normal_balance')} in ('debit', 'credit')`)
  t.check(sql`${sql.id('balance_mode')} in ('derived', 'locked')`)
  t.foreignKey(['tenant_id', 'parent_id'], 'ledger_account', ['tenant_id', 'id'])
})

export const ledgerPeriodTable: TableDef = table('ledger_period', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('starts_on').notNull())
  t.column(col.text('ends_on').notNull())
  t.column(col.text('status').notNull().default('open'))
  t.column(col.timestamp('closed_at'))
  t.column(col.text('closed_by'))
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_ledger_period_range', ['tenant_id', 'starts_on', 'ends_on'])
  t.index('ix_ledger_period_range', ['tenant_id', 'starts_on', 'ends_on', 'status'])
  t.check(sql`${sql.id('status')} in ('open', 'closed')`)
  t.check(sql`${sql.id('ends_on')} >= ${sql.id('starts_on')}`)
})

export const ledgerJournalTable: TableDef = table('ledger_journal', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('number').notNull())
  t.column(col.text('series').notNull())
  t.column(col.text('currency').notNull())
  t.column(col.text('occurred_on').notNull())
  t.column(col.text('period_id').notNull())
  t.column(col.text('status').notNull())
  t.column(col.text('reversal_of'))
  t.column(col.text('rate'))
  t.column(col.text('source_type'))
  t.column(col.text('source_id'))
  t.column(col.text('rule_id'))
  t.column(col.bigint('rule_version'))
  t.column(col.timestamp('posted_at').notNull())
  t.column(col.text('posted_by').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_ledger_journal_number', ['tenant_id', 'series', 'number'])
  t.unique('uq_ledger_journal_reversal', ['tenant_id', 'reversal_of'])
  t.index('ix_ledger_journal_period', ['tenant_id', 'period_id', 'occurred_on'])
  t.index('ix_ledger_journal_status', ['tenant_id', 'status', 'occurred_on'])
  t.check(sql`${sql.id('status')} in ('pending', 'posted', 'reversed')`)
  t.foreignKey(['tenant_id', 'period_id'], 'ledger_period', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'reversal_of'], 'ledger_journal', ['tenant_id', 'id'])
})

export const ledgerLineTable: TableDef = table('ledger_line', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('journal_id').notNull())
  t.column(col.text('account_id').notNull())
  t.column(col.bigint('amount_minor').notNull())
  t.column(col.text('currency').notNull())
  t.column(col.text('memo'))
  t.primaryKey('tenant_id', 'id')
  t.index('ix_ledger_line_journal', ['tenant_id', 'journal_id'])
  t.index('ix_ledger_line_account', ['tenant_id', 'account_id', 'currency'])
  t.check(sql`${sql.id('amount_minor')} <> 0`)
  t.foreignKey(['tenant_id', 'journal_id'], 'ledger_journal', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'account_id'], 'ledger_account', ['tenant_id', 'id'])
})

export const ledgerSnapshotTable: TableDef = table('ledger_snapshot', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('account_id').notNull())
  t.column(col.text('currency').notNull())
  t.column(col.text('as_of').notNull())
  t.column(col.bigint('balance_minor').notNull())
  t.primaryKey('tenant_id', 'account_id', 'currency', 'as_of')
  t.foreignKey(['tenant_id', 'account_id'], 'ledger_account', ['tenant_id', 'id'])
})

export const ledgerIdempotencyTable: TableDef = table('ledger_idempotency', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('key').notNull())
  t.column(col.text('request_hash').notNull())
  t.column(col.text('result_journal_id').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'key')
  t.foreignKey(['tenant_id', 'result_journal_id'], 'ledger_journal', ['tenant_id', 'id'])
})

/** Creation order: reference data first (its seed step follows), then tenant tables. */
/**
 * Columns added to tables after their first release, each its own migration
 * step. The table definitions above stay as they were released.
 */
export const ledgerAddedColumns: readonly { table: string; column: ColumnDef }[] = [
  // The memo a journal was posted with.
  { table: 'ledger_journal', column: col.text('memo').build() },
]

export const ledgerTables: readonly TableDef[] = [
  ledgerCurrencyTable,
  ledgerAccountTable,
  ledgerPeriodTable,
  ledgerJournalTable,
  ledgerLineTable,
  ledgerSnapshotTable,
  ledgerIdempotencyTable,
]

function literal(value: unknown): string {
  if (typeof value === 'string') {
    if (!/^[A-Za-z0-9 .,'()-]+$/.test(value)) {
      throw new Error(`Cannot inline seed literal: ${value}`)
    }
    return `'${value.replace(/'/g, "''")}'`
  }
  if (typeof value === 'bigint' || typeof value === 'number') {
    return String(value)
  }
  throw new Error(`Cannot inline seed parameter of type ${typeof value}`)
}

function inlineParameters(sqlText: string, params: readonly unknown[], engine: Engine): string {
  if (engine === 'postgres') {
    let out = sqlText
    for (let i = params.length; i >= 1; i -= 1) {
      out = out.split(`$${i}`).join(literal(params[i - 1]))
    }
    if (/\$\d+/.test(out)) throw new Error('Seed SQL still has placeholders after inlining')
    return out
  }
  let index = 0
  const out = sqlText.replace(/\?/g, () => literal(params[index++]))
  if (out.includes('?')) throw new Error('Seed SQL still has placeholders after inlining')
  return out
}

/**
 * The `ledger_currency` seed for one engine: a Kysely-compiled multi-row
 * insert with its parameters inlined (the migration runner executes steps
 * without parameters). MySQL has no `ON CONFLICT`, so its compiled statement
 * is rewritten to `INSERT IGNORE` — the exact transform is asserted in tests.
 */
export function currencySeedSql(engine: Engine, schema?: string): string {
  const rows: LedgerCurrencyRowShape[] = CURRENCY_SEED.map(([code, exponent, name]) => ({
    code,
    exponent: BigInt(exponent),
    name,
  }))
  const base = compileOnlyKysely<LedgerCurrencyDatabase>(engine)
  const compiled = (schema === undefined ? base : base.withSchema(schema))
    .insertInto('ledger_currency')
    .values(rows)
    .onConflict((oc) => oc.doNothing())
    .compile()
  let out = inlineParameters(compiled.sql, compiled.parameters, engine)
  if (engine === 'mysql' || engine === 'mariadb') {
    if (!out.endsWith(' on conflict do nothing')) {
      throw new Error('Unexpected MySQL seed shape; refusing to transform blindly')
    }
    out = `${out.slice(0, -' on conflict do nothing'.length).replace(/^insert into/, 'insert ignore into')}`
  }
  return out
}

function currencySeedDeleteSql(engine: Engine, schema?: string): string {
  const base = compileOnlyKysely<LedgerCurrencyDatabase>(engine)
  return (schema === undefined ? base : base.withSchema(schema))
    .deleteFrom('ledger_currency')
    .compile().sql
}

/** Seed/reference step that follows the `ledger_currency` create step. */
export function currencySeedMigrations(): readonly MigrationStep[] {
  const engineOf: Readonly<Record<DialectKind, Engine>> = {
    postgres: 'postgres',
    mysql: 'mysql',
    sqlite: 'sqlite',
  }
  return [
    {
      id: 'ledger_currency.seed',
      compile: (kind, { schema }) => ({
        up: currencySeedSql(engineOf[kind], schema),
        down: currencySeedDeleteSql(engineOf[kind], schema),
      }),
    },
  ]
}
