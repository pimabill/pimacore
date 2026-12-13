import type { Ctx } from './ctx'
import { ErpError, knownErrorCodes } from './errors'
import type { SqlExecutor } from './ports'

/**
 * Where a tenant physically lives. Placement is data on the tenant record, not
 * a code path: a mixed fleet (shared tables, one schema, one database) is
 * supported by construction.
 */
export type Placement = 'shared' | 'schema' | 'database' | 'deployment'

export interface TenantRef {
  readonly id: string
  readonly placement: Placement
  /** Schema name, database key or deployment id, depending on placement. */
  readonly locator?: string
  /** The schema version this tenant is on; posting refuses a stale tenant. */
  readonly schemaVersion?: number
}

export interface ResolvedTenant {
  readonly tenantId: string
  readonly executor: SqlExecutor
  /** Set for schema placement. Every query is qualified; `search_path` is never used. */
  readonly schema?: string
}

/** Resolves the executor for a request. Implementations are host-supplied. */
export interface TenantRouter {
  resolve(ctx: Ctx): Promise<ResolvedTenant>
  /** Migrations, export, relay and audit verification iterate over this. */
  list(): AsyncIterable<TenantRef>
}

/**
 * The only database handle a module ever sees. There is deliberately no
 * `connection` property: a module cannot reach outside its tenant or its
 * transaction.
 */
export interface ScopedDb {
  readonly tenantId: string
  readonly executor: SqlExecutor
  readonly schema?: string
}

export function scopedDb(resolved: ResolvedTenant): ScopedDb {
  return {
    tenantId: resolved.tenantId,
    executor: resolved.executor,
    ...(resolved.schema === undefined ? {} : { schema: resolved.schema }),
  }
}

/**
 * Single-tenant is a router with one entry, not a separate mode. The tenant id
 * still appears in every row, so moving to shared tables or a dedicated
 * database later needs no schema change.
 */
export function singleTenant(executor: SqlExecutor, tenantId = 't_default'): TenantRouter {
  const ref: TenantRef = { id: tenantId, placement: 'deployment' }
  return {
    async resolve(context: Ctx) {
      if (context.tenantId !== tenantId) {
        throw new ErpError({
          code: knownErrorCodes.FORBIDDEN,
          message: `This deployment serves tenant ${tenantId}, not ${context.tenantId}.`,
          fix: 'Route the request through the tenant that owns it, or use a multi-tenant router.',
          details: { expected: tenantId, received: context.tenantId },
        })
      }
      return { tenantId, executor }
    },
    async *list() {
      yield ref
    },
  }
}

/**
 * Every tenant in shared tables inside one named schema: a PostgreSQL schema,
 * a MySQL database on the same server, or an attached SQLite database, next
 * to your application's own tables. Statements are schema-qualified, so they
 * run in your transaction like any other. Use it to keep PimaCore's tables
 * out of tools that manage your own schema, such as `prisma migrate`. Create
 * the schema first, then run `erp.migrate(schema)`. Relay its outbox with
 * `createOutboxRelay({ ..., schema })`.
 */
export function inSchema(executor: SqlExecutor, schema: string): TenantRouter {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: `${JSON.stringify(schema)} is not a valid schema name.`,
      fix: 'Use letters, digits and underscores, starting with a letter or underscore (at most 63 characters).',
      details: { schema },
    })
  }
  return {
    async resolve(context: Ctx) {
      return { tenantId: context.tenantId, executor, schema }
    },
    async *list() {
      // Shared tables: migrations run once for the schema, not per tenant.
    },
  }
}
