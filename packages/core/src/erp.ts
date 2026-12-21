import { type Clock, systemClock } from './clock'
import { type EventHandler, type OperationDef, type Pipeline, runOperation } from './command'
import { defineConfig, type ErpConfigInput, type ResolvedErpConfig } from './config'
import { auditSinkToken } from './contracts'
import type { Ctx } from './ctx'
import { ErpError, invalidInput, knownErrorCodes } from './errors'
import {
  type ModuleManifest,
  type ModuleRuntime,
  permissionRegistry,
  type ScopedDbResolver,
  type ServiceFactory,
  sortModules,
  validateModules,
} from './module'
import type {
  AuditAppendInput,
  AuditSink,
  DialectKind,
  OutboxPort,
  SequencePort,
  SqlExecutor,
  TransactionRunner,
} from './ports'
import type { JsonSchema } from './schema-builder'
import { type ScopedDb, scopedDb, type TenantRouter } from './tenancy'

export interface OperationDescription {
  readonly name: string
  readonly kind: 'command' | 'query'
  readonly module: string
  readonly permission: string
  readonly description: string
  readonly input: JsonSchema
  /** Set on the few commands that write only audit-integrity records. */
  readonly selfAudited?: string
  /** Only other modules may run it; leave it out of public surfaces. */
  readonly internal?: true
}

export interface ModuleDescription {
  readonly id: string
  readonly version: string
  readonly services: readonly string[]
  readonly events: readonly string[]
  readonly permissions: readonly string[]
  readonly provides: readonly string[]
  readonly deps: readonly string[]
  /** Events the module consumes. */
  readonly listensTo: readonly string[]
  /** Events it handles inside the emitting transaction (a subset of `listensTo`). */
  readonly handles: readonly string[]
}

export interface ErpDescription {
  readonly modules: readonly ModuleDescription[]
  readonly permissions: readonly string[]
  /** Every command and query, with its permission and input schema. */
  readonly operations: readonly OperationDescription[]
  readonly dialect: DialectKind
}

type ServicesOf<M> =
  M extends ModuleManifest<infer S>
    ? { [K in keyof S]: S[K] extends ServiceFactory<infer R> ? R : never }
    : Record<string, unknown>

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (
  value: infer I,
) => void
  ? I
  : never

/** The flat, typed service surface of an `Erp`: one property per service name. */
export type ErpServices<M extends readonly ModuleManifest[]> = UnionToIntersection<
  ServicesOf<M[number]>
>

/**
 * The kernel handle. `withTx` rebinds the same services to a host-owned
 * transaction; everything below it sees a `ScopedDb` and nothing else.
 * Migrations run through `erp.migrate()` on the umbrella `pimacore` handle
 * (or `runMigrations` from `@pimacore/storage` directly).
 */
export type Erp<M extends readonly ModuleManifest[] = readonly ModuleManifest[]> = {
  readonly modules: readonly ModuleManifest[]
  readonly permissions: readonly string[]
  readonly services: ErpServices<M> & Record<string, unknown>
  readonly dialect: DialectKind
  withTx(executor: SqlExecutor): Erp<M>
  describe(): ErpDescription
  /**
   * Run any public operation by the name `describe()` lists, with untyped
   * input: the entry point for HTTP handlers, RPC and agents. The input is
   * validated by the operation's schema and the permission is checked, as
   * through the typed services. Internal operations are refused.
   */
  execute(operation: string, ctx: Ctx, input: unknown): Promise<unknown>
  /**
   * Run every installed module's `<module>.verify` query (ledger, documents,
   * payments, audit, and any pack that defines one) and combine the results.
   * Each check needs its own read permission on `ctx`.
   */
  verify(ctx: Ctx): Promise<ErpVerifyResult>
} & ErpServices<M>

/** The combined result of `erp.verify()`: valid only when every module's check is. */
export interface ErpVerifyResult {
  readonly valid: boolean
  /** Each module's own result, keyed by module id. */
  readonly modules: Readonly<Record<string, { readonly valid: boolean } & Record<string, unknown>>>
}

/**
 * Builds the outbox writer for one binding (default executor or a `withTx`
 * transaction). Supplied by `@pimacore/storage` (`createOutboxPort`), which
 * owns the table; the umbrella `pimacore` `createErp` wires it for you.
 */
export type OutboxPortFactory = (resolveDb: ScopedDbResolver, clock: Clock) => OutboxPort

/**
 * Builds the sequence allocator for one binding. Supplied by
 * `@pimacore/storage` (`createSequencePort`); the umbrella wires it.
 */
export type SequencePortFactory = (
  resolveDb: ScopedDbResolver,
  dialect: DialectKind,
) => SequencePort

export interface CreateErpOptions<M extends readonly ModuleManifest[]> {
  /** The default executor, used for migrations and reads outside a transaction. */
  readonly db: SqlExecutor
  readonly modules: M
  readonly clock?: Clock
  /** Tenancy placement. Defaults to serving any tenant from `db` (shared tables). */
  readonly tenancy?: TenantRouter
  /** SQL dialect. Defaults to the dialect stamped on `db` by a storage adapter. */
  readonly dialect?: DialectKind
  readonly config?: ErpConfigInput
  /** Outbox writer factory from `@pimacore/storage`. Required unless using the umbrella package. */
  readonly outbox?: OutboxPortFactory
  /** Sequence allocator from `@pimacore/storage`. Needed by modules that number documents. */
  readonly sequences?: SequencePortFactory
  /**
   * Runs each command called on the default handle in its own transaction,
   * so it is atomic even when the host has none open. Commands on a `withTx`
   * handle never open another one. Build it with the runners in
   * `@pimacore/storage` (`pgPoolTransactions`, `mysqlPoolTransactions`, ...).
   */
  readonly transactions?: TransactionRunner
  /**
   * What a command on the default handle does when no `transactions` runner
   * is given. `'allow'` (the default) runs it without a transaction, which
   * is not atomic on PostgreSQL and MySQL. `'refuse'` fails it with
   * `TRANSACTION_REQUIRED` before anything is written.
   */
  readonly outsideTransaction?: 'allow' | 'refuse'
}

/** Shared with the umbrella `createErp`, which performs the same dialect check. */
export const UNKNOWN_DIALECT_FIX =
  'Wrap your client with pgExecutor(), mysqlExecutor() or sqliteExecutor() from @pimacore/storage (they stamp the dialect), or pass dialect explicitly.'

function moduleInvalid(message: string, fix: string): ErpError {
  return new ErpError({ code: knownErrorCodes.MODULE_INVALID, message, fix })
}

/** Default placement: every tenant lives in the default executor, ids come from the request ctx. */
function defaultRouter(db: SqlExecutor): TenantRouter {
  return {
    async resolve(context: Ctx) {
      return { tenantId: context.tenantId, executor: db }
    },
    async *list() {
      // The default router does not enumerate tenants; migrations fan out
      // per physical database, not per tenant, in shared placement.
    },
  }
}

/**
 * Create the kernel. Validates the module graph, merges the permission
 * registry, requires the mandatory audit module, and binds every service
 * factory to a tenant-resolving runtime. Nothing touches the database here:
 * migrations are the host's explicit `migrate()` call.
 */
export async function createErp<const M extends readonly ModuleManifest[]>(
  options: CreateErpOptions<M>,
): Promise<Erp<M>> {
  const clock = options.clock ?? systemClock
  const config: ResolvedErpConfig = defineConfig(options.config)
  if (options.outbox === undefined) {
    throw invalidInput(
      'createErp needs an outbox writer for this binding.',
      undefined,
      'Pass outbox: createOutboxPort(engine) from @pimacore/storage, or import createErp from the umbrella `pimacore` package, which wires it automatically.',
    )
  }
  const outboxFactory = options.outbox
  const dialect: DialectKind | undefined = options.dialect ?? options.db.dialect
  if (dialect === undefined) {
    throw invalidInput(
      'createErp cannot tell which SQL dialect the executor speaks.',
      undefined,
      UNKNOWN_DIALECT_FIX,
    )
  }

  const ordered = sortModules(options.modules)
  validateModules(ordered)
  const permissions = permissionRegistry(ordered)
  const registered = new Set<OperationDef>(
    ordered.flatMap((module) => [...(module.commands ?? []), ...(module.queries ?? [])]),
  )
  const handlers = new Map<string, { module: string; handle: EventHandler }[]>()
  for (const module of ordered) {
    for (const [event, handle] of Object.entries(module.on ?? {})) {
      handlers.set(event, [...(handlers.get(event) ?? []), { module: module.id, handle }])
    }
  }
  const pipeline: Pipeline = { registered, handlers }
  const byName = new Map<string, OperationDef>(
    [...registered].map((operation) => [operation.name, operation]),
  )
  const verifiers = ordered.flatMap((module) =>
    (module.queries ?? [])
      .filter(
        (operation) => operation.name === `${module.id}.verify` && operation.internal !== true,
      )
      .map((operation) => ({ module: module.id, operation })),
  )
  const operations: OperationDescription[] = ordered.flatMap((module) =>
    [...(module.commands ?? []), ...(module.queries ?? [])].map((operation) => ({
      name: operation.name,
      kind: operation.kind,
      module: module.id,
      permission: operation.permission,
      description: operation.description,
      input: operation.input.toJSONSchema(),
      ...(operation.internal === true ? { internal: true as const } : {}),
      ...(operation.kind === 'command' && operation.selfAudited !== undefined
        ? { selfAudited: operation.selfAudited }
        : {}),
    })),
  )
  operations.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const sequencesFactory = options.sequences
  const transactions = options.transactions
  const outsideTransaction = options.outsideTransaction ?? 'allow'
  if (outsideTransaction !== 'allow' && outsideTransaction !== 'refuse') {
    throw invalidInput(
      `outsideTransaction must be 'allow' or 'refuse', not ${JSON.stringify(outsideTransaction)}.`,
      undefined,
      "Pass outsideTransaction: 'refuse' to refuse commands outside a transaction, or leave it out.",
    )
  }
  const router: TenantRouter = options.tenancy ?? defaultRouter(options.db)

  // The audit module is mandatory and cannot be removed. Core
  // finds its sink by `auditSinkToken` and its public `audit` service, so core never
  // imports the audit package. The sink is bound per build (below): each
  // `withTx` handle's services must audit through that handle's transaction,
  // and concurrent handles must never cross-wire.

  const baseResolve = async (context: Ctx, executorOverride?: SqlExecutor): Promise<ScopedDb> => {
    const resolved = await router.resolve(context)
    if (resolved.tenantId !== context.tenantId) {
      throw new ErpError({
        code: knownErrorCodes.FORBIDDEN,
        message: `Tenant mismatch: the request is for ${context.tenantId} but the router resolved ${resolved.tenantId}.`,
        fix: 'Resolve each tenant from its own record; a mismatch is never a routing shortcut.',
        details: { requested: context.tenantId, resolved: resolved.tenantId },
      })
    }
    return scopedDb({
      tenantId: resolved.tenantId,
      executor: executorOverride ?? resolved.executor,
      ...(resolved.schema === undefined ? {} : { schema: resolved.schema }),
    })
  }

  const build = (executorOverride?: SqlExecutor): Erp<M> => assemble(executorOverride).erp

  const assemble = (
    executorOverride?: SqlExecutor,
  ): { readonly erp: Erp<M>; readonly runtime: ModuleRuntime } => {
    const resolveDb: ScopedDbResolver = (context: Ctx) => baseResolve(context, executorOverride)
    const outboxPort = outboxFactory(resolveDb, clock)
    const noSequences = async (): Promise<never> => {
      throw invalidInput(
        'No sequence allocator is bound.',
        undefined,
        'Pass sequences: createSequencePort() from @pimacore/storage, or import createErp from the umbrella `pimacore` package, which wires it.',
      )
    }
    const sequencePort: SequencePort = sequencesFactory?.(resolveDb, dialect) ?? {
      next: noSequences,
      current: noSequences,
    }
    let auditSink: AuditSink | undefined
    // A command on the default handle is outside any host transaction. With a
    // runner it runs in its own, on a handle bound to it; with 'refuse' it
    // fails before writing. A `withTx` handle is already inside the host's.
    const atBoundary = <T>(
      operation: OperationDef,
      work: (bound: ModuleRuntime) => Promise<T>,
    ): Promise<T> => {
      if (executorOverride !== undefined || operation.kind !== 'command') return work(runtime)
      if (transactions !== undefined) {
        return transactions.transaction((tx) => work(assemble(tx).runtime))
      }
      if (outsideTransaction === 'refuse') {
        return Promise.reject(
          new ErpError({
            code: knownErrorCodes.TRANSACTION_REQUIRED,
            message: `Command ${operation.name} was called outside a transaction, and this Erp refuses that.`,
            fix: 'Call it on erp.withTx(executor) inside your own transaction, or pass transactions to createErp (for example pgPoolTransactions(pool)) so each command runs in one.',
            details: { operation: operation.name },
          }),
        )
      }
      return work(runtime)
    }
    const services: Record<string, unknown> = {}
    const internals: Record<string, unknown> = {}
    const runtime: ModuleRuntime = {
      clock,
      config,
      dialect,
      permissions,
      services,
      internals,
      sequences: sequencePort,
      run: (operation, context, input) =>
        atBoundary(operation, (bound) =>
          runOperation(bound, pipeline, operation, context, input, { trusted: false }),
        ),
      runInternal: (operation, context, input) =>
        atBoundary(operation, (bound) =>
          runOperation(bound, pipeline, operation, context, input, { trusted: true }),
        ),
      resolveDb,
      audit: async (context: Ctx, input: AuditAppendInput) => {
        if (auditSink === undefined) {
          throw moduleInvalid(
            'No audit service is bound.',
            'Install audit() from @pimacore/audit; the umbrella `pimacore` createErp does this for you.',
          )
        }
        await auditSink.append(context, input)
      },
      outbox: (context: Ctx, input) => outboxPort.append(context, input),
    }

    for (const module of ordered) {
      for (const [name, factory] of Object.entries(module.services)) {
        services[name] = factory(runtime)
      }
      for (const provision of module.provides ?? []) {
        internals[provision.token.id] = provision.factory(runtime)
      }
    }

    const sink = internals[auditSinkToken.id] as Partial<AuditSink> | undefined
    const auditService = services.audit as Record<string, unknown> | undefined
    if (
      sink === undefined ||
      typeof sink.append !== 'function' ||
      auditService === undefined ||
      typeof auditService.verify !== 'function' ||
      typeof auditService.timeline !== 'function'
    ) {
      throw moduleInvalid(
        'pimacore requires the audit module, and it cannot be disabled or removed.',
        'Pass audit() from @pimacore/audit in modules — or import createErp from the umbrella `pimacore` package, which installs it automatically.',
      )
    }
    auditSink = sink as AuditSink

    const erp: Record<string, unknown> = {
      modules: ordered,
      permissions,
      services,
      dialect,
      withTx: (executor: SqlExecutor) => {
        if (executor.dialect !== undefined && executor.dialect !== dialect) {
          throw invalidInput(
            `withTx executor speaks ${executor.dialect}, this Erp speaks ${dialect}.`,
            { expected: dialect, received: executor.dialect },
          )
        }
        return build(executor)
      },
      execute: (name: string, context: Ctx, input: unknown) => {
        const operation = byName.get(name)
        if (operation === undefined) {
          return Promise.reject(
            new ErpError({
              code: knownErrorCodes.NOT_FOUND,
              message: `No installed module defines an operation named ${JSON.stringify(name)}.`,
              fix: 'Use a name listed by erp.describe().operations.',
              details: { operation: name },
            }),
          )
        }
        return runtime.run(operation, context, input as never)
      },
      verify: async (context: Ctx): Promise<ErpVerifyResult> => {
        const modules: Record<string, { valid: boolean } & Record<string, unknown>> = {}
        for (const { module, operation } of verifiers) {
          const result = (await runtime.run(operation, context, {} as never)) as { valid?: unknown }
          modules[module] = { ...(result as Record<string, unknown>), valid: result.valid === true }
        }
        return { valid: Object.values(modules).every((result) => result.valid), modules }
      },
      describe: (): ErpDescription => ({
        modules: ordered.map((module) => ({
          id: module.id,
          version: module.version,
          services: Object.keys(module.services).sort(),
          events: [...(module.emits ?? [])],
          permissions: [...(module.permissions ?? [])],
          provides: (module.provides ?? []).map((provision) => provision.token.id),
          deps: Object.values(module.deps ?? {}).map((dependency) => dependency.id),
          listensTo: [...(module.listensTo ?? [])],
          handles: Object.keys(module.on ?? {}),
        })),
        permissions: [...permissions],
        operations,
        dialect,
      }),
    }
    for (const [name, service] of Object.entries(services)) {
      erp[name] = service
    }
    return { erp: erp as Erp<M>, runtime }
  }

  return build()
}
