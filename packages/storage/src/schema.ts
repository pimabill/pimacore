import type { DialectKind, MigrationStep } from '@pimacore/core'
import { invalidInput } from '@pimacore/core'
import { type Expression, type Kysely, sql } from 'kysely'
import type { Engine } from './capabilities'
import { dialectKindOf } from './capabilities'
import { compileOnlyKysely } from './kysely-dialect'

/**
 * The portable schema DSL, compiled by Kysely's schema builder (ADR: the
 * schema is defined once and emits DDL for all three dialects). Table
 * definitions are plain data; `createTableSql` & friends feed them to
 * Kysely's builder and compile per engine — no SQL text is assembled here.
 *
 * MySQL cannot use `TEXT` in keys, so `text` compiles to `VARCHAR(191)`
 * there (four-column composite keys stay inside InnoDB's 3072-byte index
 * limit); genuinely long payloads use `longtext`.
 */

export type ColumnKind = 'text' | 'longtext' | 'bigint' | 'boolean' | 'timestamp' | 'blob'

export interface ColumnDef {
  readonly name: string
  readonly kind: ColumnKind
  readonly notNull: boolean
  readonly defaultValue?: string | number | boolean
}

export class ColumnBuilder {
  readonly name: string
  readonly kind: ColumnKind
  #notNull = false
  #defaultValue: string | number | boolean | undefined

  constructor(name: string, kind: ColumnKind) {
    assertIdentifier(name)
    this.name = name
    this.kind = kind
  }

  notNull(): this {
    this.#notNull = true
    return this
  }

  default(value: string | number | boolean): this {
    this.#defaultValue = value
    return this
  }

  build(): ColumnDef {
    return {
      name: this.name,
      kind: this.kind,
      notNull: this.#notNull,
      ...(this.#defaultValue === undefined ? {} : { defaultValue: this.#defaultValue }),
    }
  }
}

export const col = {
  text: (name: string): ColumnBuilder => new ColumnBuilder(name, 'text'),
  longtext: (name: string): ColumnBuilder => new ColumnBuilder(name, 'longtext'),
  bigint: (name: string): ColumnBuilder => new ColumnBuilder(name, 'bigint'),
  bool: (name: string): ColumnBuilder => new ColumnBuilder(name, 'boolean'),
  timestamp: (name: string): ColumnBuilder => new ColumnBuilder(name, 'timestamp'),
  blob: (name: string): ColumnBuilder => new ColumnBuilder(name, 'blob'),
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

function assertIdentifier(name: string): void {
  if (!IDENTIFIER.test(name)) {
    throw invalidInput(`Invalid SQL identifier: ${name}`, { identifier: name })
  }
}

export interface IndexOptions {
  /** MySQL-only key prefix lengths, for indexing a prefix of a longtext column. Ignored elsewhere. */
  readonly prefix?: Readonly<Record<string, number>>
}

export interface IndexDef {
  readonly name: string
  readonly columns: readonly string[]
  readonly unique: boolean
  readonly prefix?: Readonly<Record<string, number>>
}

export interface ForeignKeyDef {
  readonly columns: readonly string[]
  readonly referencesTable: string
  readonly referencesColumns: readonly string[]
}

export interface TableDef {
  readonly name: string
  readonly columns: readonly ColumnDef[]
  readonly primaryKey: readonly string[]
  readonly uniques: readonly IndexDef[]
  readonly indexes: readonly IndexDef[]
  readonly checks: readonly Expression<unknown>[]
  readonly foreignKeys: readonly ForeignKeyDef[]
  readonly tenantScoped: boolean
}

class TableBuilder {
  readonly #name: string
  readonly #columns: ColumnDef[] = []
  #primaryKey: readonly string[] = []
  readonly #uniques: IndexDef[] = []
  readonly #indexes: IndexDef[] = []
  readonly #checks: Expression<unknown>[] = []
  readonly #foreignKeys: ForeignKeyDef[] = []
  #tenantScoped = true

  constructor(name: string) {
    assertIdentifier(name)
    this.#name = name
  }

  column(builder: ColumnBuilder): this {
    this.#columns.push(builder.build())
    return this
  }

  primaryKey(...columns: string[]): this {
    this.#primaryKey = columns
    return this
  }

  unique(name: string, columns: readonly string[], options?: IndexOptions): this {
    assertIdentifier(name)
    this.#uniques.push({
      name,
      columns,
      unique: true,
      ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
    })
    return this
  }

  index(name: string, columns: readonly string[], options?: IndexOptions): this {
    assertIdentifier(name)
    this.#indexes.push({
      name,
      columns,
      unique: false,
      ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
    })
    return this
  }

  /** A CHECK expression built with the `sql` template, e.g. sql`${sql.id('amount')} <> 0`. */
  check(expression: Expression<unknown>): this {
    this.#checks.push(expression)
    return this
  }

  foreignKey(
    columns: readonly string[],
    referencesTable: string,
    referencesColumns: readonly string[],
  ): this {
    this.#foreignKeys.push({ columns, referencesTable, referencesColumns })
    return this
  }

  tenantScoped(scoped: boolean): this {
    this.#tenantScoped = scoped
    return this
  }

  build(): TableDef {
    const names = new Set<string>()
    for (const column of this.#columns) {
      if (names.has(column.name)) {
        throw invalidInput(`Table ${this.#name} declares column ${column.name} twice.`)
      }
      names.add(column.name)
    }
    if (this.#primaryKey.length === 0) {
      throw invalidInput(`Table ${this.#name} needs a primary key.`)
    }
    const assertKnown = (context: string, columns: readonly string[]): void => {
      for (const column of columns) {
        if (!names.has(column)) {
          throw invalidInput(`Table ${this.#name}: ${context} references unknown column ${column}.`)
        }
      }
    }
    assertKnown('primary key', this.#primaryKey)
    for (const index of [...this.#uniques, ...this.#indexes])
      assertKnown(`index ${index.name}`, index.columns)
    for (const fk of this.#foreignKeys) assertKnown('foreign key', fk.columns)

    return {
      name: this.#name,
      columns: [...this.#columns],
      primaryKey: [...this.#primaryKey],
      uniques: [...this.#uniques],
      indexes: [...this.#indexes],
      checks: [...this.#checks],
      foreignKeys: [...this.#foreignKeys],
      tenantScoped: this.#tenantScoped,
    }
  }
}

/** Define one portable table. See the ledger/audit/fields schemas for usage. */
export function table(name: string, build: (t: TableBuilder) => void): TableDef {
  const builder = new TableBuilder(name)
  build(builder)
  return builder.build()
}

export { dialectKindOf }

/** The Kysely data type a portable column kind compiles to on an engine. */
export function columnTypeSql(kind: ColumnKind, engine: Engine): string {
  switch (engine) {
    case 'postgres':
      switch (kind) {
        case 'text':
        case 'longtext':
          return 'text'
        case 'bigint':
          return 'bigint'
        case 'boolean':
          return 'boolean'
        case 'timestamp':
          return 'timestamp'
        case 'blob':
          return 'bytea'
      }
      break
    case 'mysql':
    case 'mariadb':
      switch (kind) {
        case 'text':
          return 'varchar(191)'
        case 'longtext':
          return 'mediumtext'
        case 'bigint':
          return 'bigint'
        case 'boolean':
          return 'tinyint(1)'
        case 'timestamp':
          return 'datetime(6)'
        case 'blob':
          return 'blob'
      }
      break
    case 'sqlite':
      switch (kind) {
        case 'text':
        case 'longtext':
        case 'timestamp':
          return 'text'
        case 'bigint':
        case 'boolean':
          return 'integer'
        case 'blob':
          return 'blob'
      }
      break
  }
}

function defaultLiteral(engine: Engine, value: string | number | boolean): string {
  if (typeof value === 'boolean') {
    if (engine === 'postgres') return value ? 'true' : 'false'
    return value ? '1' : '0'
  }
  if (typeof value === 'number') return String(value)
  return `'${value.replace(/'/g, "''")}'`
}

export interface CompileOptions {
  readonly schema?: string
  readonly ifNotExists?: boolean
  /** False omits foreign keys and check constraints (the guardless profile). */
  readonly guards?: boolean
}

function compileKysely(engine: Engine): Kysely<Record<string, never>> {
  return compileOnlyKysely<Record<string, never>>(engine)
}

function qualified(schema: string | undefined, name: string): string {
  return schema === undefined ? name : `${schema}.${name}`
}

export function createTableSql(
  def: TableDef,
  engine: Engine,
  options: CompileOptions = {},
): string {
  const base = compileKysely(engine)
  const guards = options.guards ?? true
  // SQLite foreign keys cannot name another database: inside an attached
  // database only the table itself is qualified, and references stay local.
  const sqliteSchema = engine === 'sqlite' && options.schema !== undefined
  const db = options.schema === undefined || sqliteSchema ? base : base.withSchema(options.schema)
  let builder = db.schema.createTable(sqliteSchema ? qualified(options.schema, def.name) : def.name)
  if (options.ifNotExists ?? true) builder = builder.ifNotExists()
  for (const column of def.columns) {
    const type = columnTypeSql(column.kind, engine)
    const defaultValue = column.defaultValue
    builder = builder.addColumn(column.name, sql.raw(type), (cb) => {
      let next = cb
      if (defaultValue !== undefined)
        next = next.defaultTo(sql.raw(defaultLiteral(engine, defaultValue)))
      if (column.notNull) next = next.notNull()
      return next
    })
  }
  builder = builder.addPrimaryKeyConstraint(`${def.name}_pkey`, [...def.primaryKey] as never)
  if (guards) {
    let checkIndex = 0
    for (const column of def.columns) {
      if (column.kind === 'boolean' && engine !== 'postgres') {
        builder = builder.addCheckConstraint(
          `${def.name}_bool_${column.name}`,
          sql`${sql.id(column.name)} in (0, 1)`,
        )
      }
    }
    for (const check of def.checks) {
      builder = builder.addCheckConstraint(`${def.name}_check_${checkIndex}`, check)
      checkIndex += 1
    }
    let fkIndex = 0
    for (const fk of def.foreignKeys) {
      builder = builder.addForeignKeyConstraint(
        `${def.name}_fk_${fkIndex}`,
        [...fk.columns] as never,
        fk.referencesTable,
        [...fk.referencesColumns],
      )
      fkIndex += 1
    }
  }
  return builder.compile().sql
}

export function createIndexSql(
  def: TableDef,
  index: IndexDef,
  engine: Engine,
  options: CompileOptions = {},
): string {
  const columns = index.columns.map((column) => {
    const prefix = engine === 'mysql' || engine === 'mariadb' ? index.prefix?.[column] : undefined
    return prefix === undefined
      ? sql.id(column)
      : sql`${sql.id(column)}(${sql.raw(String(prefix))})`
  })
  if (engine === 'sqlite' && options.schema !== undefined) {
    // SQLite qualifies the index name, never the table: the index always
    // lives in its table's database.
    return sql`create ${sql.raw(index.unique ? 'unique ' : '')}index if not exists ${sql.id(options.schema, index.name)} on ${sql.id(def.name)} (${sql.join(columns)})`.compile(
      compileKysely(engine),
    ).sql
  }
  const base = compileKysely(engine)
  const db = options.schema === undefined ? base : base.withSchema(options.schema)
  let builder = db.schema.createIndex(index.name).on(qualified(options.schema, def.name))
  // MySQL has no CREATE INDEX IF NOT EXISTS; the runner tolerates
  // already-exists errors so re-runs stay resumable there.
  if (engine !== 'mysql' && engine !== 'mariadb') builder = builder.ifNotExists()
  if (index.unique) builder = builder.unique()
  builder = builder.columns(columns as never)
  return builder.compile().sql
}

export function dropIndexSql(
  def: TableDef,
  index: IndexDef,
  engine: Engine,
  options: CompileOptions = {},
): string {
  const name = (...parts: string[]) =>
    options.schema === undefined ? sql.id(...parts) : sql.id(options.schema, ...parts)
  // PostgreSQL and SQLite name the index alone (it lives in its table's
  // schema). MySQL names the table and has no DROP INDEX IF EXISTS.
  const statement =
    engine === 'mysql' || engine === 'mariadb'
      ? sql`drop index ${sql.id(index.name)} on ${name(def.name)}`
      : sql`drop index if exists ${name(index.name)}`
  return statement.compile(compileKysely(engine)).sql
}

export function dropTableSql(def: TableDef, engine: Engine, options: CompileOptions = {}): string {
  const base = compileKysely(engine)
  const db = options.schema === undefined ? base : base.withSchema(options.schema)
  return db.schema.dropTable(def.name).ifExists().compile().sql
}

const ENGINE_FOR_KIND: Readonly<Record<DialectKind, Engine>> = {
  postgres: 'postgres',
  mysql: 'mysql',
  sqlite: 'sqlite',
}

export interface TableMigrationOptions {
  /** Qualify every statement with this schema (schema-per-tenant placement). */
  readonly schema?: string
}

/**
 * Turn a table definition into resumable migration steps: one CREATE TABLE,
 * then one step per unique/index. Steps compile at migrate time for the
 * dialect and the profile (guards on or off), so a manifest is
 * engine- and profile-agnostic.
 *
 * Steps are history: once released, the definition a step was built from
 * must not change. Express later changes as new steps. The migration lock
 * test (`migrations.lock.json`) catches an edit before any database does.
 */
export function tableMigrations(
  def: TableDef,
  options: TableMigrationOptions = {},
): readonly MigrationStep[] {
  // A schema fixed here wins; otherwise the runner's schema (if any) applies.
  const schemaOf = (compileSchema: string | undefined) => {
    const schema = options.schema ?? compileSchema
    return schema === undefined ? {} : { schema }
  }
  const steps: MigrationStep[] = [
    {
      id: `${def.name}.create`,
      compile: (kind, { guards, schema }) => ({
        up: createTableSql(def, ENGINE_FOR_KIND[kind], { ...schemaOf(schema), guards }),
        down: dropTableSql(def, ENGINE_FOR_KIND[kind], schemaOf(schema)),
      }),
    },
  ]
  const indexStep = (index: IndexDef, label: 'unique' | 'index'): MigrationStep => ({
    id: `${def.name}.${label}.${index.name}`,
    droppedWith: `${def.name}.create`,
    compile: (kind, { schema }) => ({
      up: createIndexSql(def, index, ENGINE_FOR_KIND[kind], schemaOf(schema)),
      down: dropIndexSql(def, index, ENGINE_FOR_KIND[kind], schemaOf(schema)),
    }),
  })
  for (const index of def.uniques) steps.push(indexStep(index, 'unique'))
  for (const index of def.indexes) steps.push(indexStep(index, 'index'))
  return steps
}

/**
 * A migration step that adds one column to an existing table: the way to
 * grow a released table, since its create step must not change. The column
 * must be nullable or carry a default, so existing rows stay valid.
 */
export function addColumnMigration(
  tableName: string,
  column: ColumnDef,
  options: TableMigrationOptions = {},
): MigrationStep {
  if (column.notNull && column.defaultValue === undefined) {
    throw invalidInput(
      `Column ${tableName}.${column.name} is NOT NULL without a default; existing rows would have no value.`,
      { table: tableName, column: column.name },
      'Make the column nullable, or give it a default.',
    )
  }
  return {
    id: `${tableName}.column.${column.name}`,
    compile: (kind, { schema: compileSchema }) => {
      const engine = ENGINE_FOR_KIND[kind]
      const schema = options.schema ?? compileSchema
      const base = compileKysely(engine)
      const db = schema === undefined ? base : base.withSchema(schema)
      const type = columnTypeSql(column.kind, engine)
      const defaultValue = column.defaultValue
      const up = db.schema
        .alterTable(tableName)
        .addColumn(column.name, sql.raw(type), (cb) => {
          let next = cb
          if (defaultValue !== undefined)
            next = next.defaultTo(sql.raw(defaultLiteral(engine, defaultValue)))
          if (column.notNull) next = next.notNull()
          return next
        })
        .compile().sql
      const down = db.schema.alterTable(tableName).dropColumn(column.name).compile().sql
      return { up, down }
    },
  }
}
