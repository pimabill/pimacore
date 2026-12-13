import { type DialectKind, ErpError, knownErrorCodes, type SqlExecutor } from '@pimacore/core'
import type {
  CompiledQuery,
  DatabaseConnection,
  Driver,
  QueryResult,
  TransactionSettings,
} from 'kysely'
import type { Engine } from './capabilities'
import { dialectKindOf, engineForKind } from './capabilities'

const WRITE_NODES = new Set([
  'InsertQueryNode',
  'UpdateQueryNode',
  'DeleteQueryNode',
  'MergeQueryNode',
  'CreateTableNode',
  'CreateIndexNode',
  'AlterTableNode',
  'DropTableNode',
  'DropIndexNode',
])

/**
 * Parameter conversion at the driver boundary — the one place values are
 * reshaped for the wire: booleans become `1`/`0` outside PostgreSQL,
 * bigints become strings for PostgreSQL/MySQL (whose drivers cannot bind
 * them reliably; `node:sqlite` binds bigint natively), dates and ISO
 * timestamp strings become MySQL `DATETIME` literals (`YYYY-MM-DD HH:MM:SS`,
 * which rejects the `T…Z` ISO form PostgreSQL accepts), `undefined`
 * becomes `null`. Service code stays fully typed; this conversion is
 * invisible above this line.
 */
const ISO_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)Z$/

function convertParam(kind: DialectKind, value: unknown): unknown {
  if (value === undefined) return null
  const normalised = value instanceof Date ? value.toISOString() : value
  if (typeof normalised === 'string' && kind === 'mysql') {
    const match = ISO_TIMESTAMP.exec(normalised)
    if (match !== null) return `${match[1]} ${match[2]}`
  }
  if (value instanceof Date) return normalised
  if (typeof value === 'boolean') {
    if (kind === 'postgres') return value
    return value ? 1 : 0
  }
  if (typeof value === 'bigint') {
    if (kind === 'sqlite') return value
    return value.toString()
  }
  return value
}

class ExecutorConnection implements DatabaseConnection {
  readonly #executor: SqlExecutor
  readonly #kind: DialectKind

  constructor(executor: SqlExecutor, kind: DialectKind) {
    this.#executor = executor
    this.#kind = kind
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const kind = compiledQuery.query.kind
    const params = compiledQuery.parameters.map((param) => convertParam(this.#kind, param))
    if (WRITE_NODES.has(kind)) {
      const { affected } = await this.#executor.execute(compiledQuery.sql, params)
      return { numAffectedRows: BigInt(affected), rows: [] }
    }
    const rows = await this.#executor.query<R>(compiledQuery.sql, params)
    return { rows }
  }

  // biome-ignore lint/correctness/useYield: streaming is deliberately unsupported
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: 'streamQuery is not available through the PimaCore executor.',
      fix: 'Use a normal query, or stream with your own database client.',
    })
  }
}

function hostOwnsTransaction(): ErpError {
  return new ErpError({
    code: knownErrorCodes.TRANSACTION_OWNED_BY_HOST,
    message: 'pimacore does not begin, commit or roll back transactions it does not own.',
    fix: 'Open the transaction with your database client, then call erp.withTx(tx) with its handle.',
  })
}

/**
 * A Kysely driver that routes every compiled query through an executor bound
 * to the host's transaction. This is what makes "post inside your transaction"
 * true for pg, mysql2, SQLite, Drizzle and Prisma without the kit owning a pool.
 */
export class ExecutorDriver implements Driver {
  readonly #connection: ExecutorConnection

  constructor(executor: SqlExecutor, engine?: Engine) {
    const resolved: Engine | undefined =
      engine ?? (executor.dialect === undefined ? undefined : engineForKind(executor.dialect))
    this.#connection = new ExecutorConnection(
      executor,
      resolved === undefined ? 'postgres' : dialectKindOf(resolved),
    )
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.#connection
  }

  async beginTransaction(
    _connection: DatabaseConnection,
    _settings: TransactionSettings,
  ): Promise<void> {
    throw hostOwnsTransaction()
  }

  async commitTransaction(_connection: DatabaseConnection): Promise<void> {
    throw hostOwnsTransaction()
  }

  async rollbackTransaction(_connection: DatabaseConnection): Promise<void> {
    throw hostOwnsTransaction()
  }

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {}
}
