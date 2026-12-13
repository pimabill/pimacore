import type { Clock } from './clock'
import type { EventHandler, OperationDef } from './command'
import type { ResolvedErpConfig } from './config'
import type { Provision, TokenMap } from './contracts'
import type { Ctx } from './ctx'
import { ErpError, knownErrorCodes } from './errors'
import type {
  AuditAppendInput,
  CapabilityName,
  DialectKind,
  OutboxAppendInput,
  SequencePort,
} from './ports'
import type { ScopedDb } from './tenancy'

export interface MenuItem {
  readonly label: string
  readonly path: string
}

/** What a step is compiled for at migrate time. */
export interface MigrationCompileOptions {
  /** False for the guardless profile: no foreign keys or check constraints. */
  readonly guards: boolean
  /**
   * Qualify every table with this schema (PostgreSQL schema, MySQL database,
   * SQLite attached database). Set when migrating into a named schema.
   */
  readonly schema?: string
}

export interface MigrationStep {
  readonly id: string
  /**
   * Forward SQL: exactly one statement, compiled for every dialect, or the
   * default when a dialect has no override. Must be safe to resume on
   * engines that auto-commit DDL (MySQL). Omit when `compile` is given.
   */
  readonly up?: string
  /** Per-dialect forward SQL, for statements with no portable spelling. */
  readonly upByDialect?: Partial<Record<DialectKind, string>>
  /** Reverse SQL, or omit and give `irreversibleReason`. */
  readonly down?: string
  /** Per-dialect reverse SQL. Takes precedence over `down`. */
  readonly downByDialect?: Partial<Record<DialectKind, string>>
  readonly irreversibleReason?: string
  /**
   * The id of a step whose rollback also removes what this one created, as
   * dropping a table removes its indexes. Rollback skips this step's own
   * reverse SQL when that step is rolled back in the same run.
   */
  readonly droppedWith?: string
  /** Capabilities this step needs. The runner fails with a clear error when one is absent. */
  readonly requires?: readonly CapabilityName[]
  /**
   * Compile the step at migrate time for a dialect and profile. Takes
   * precedence over the static SQL fields; schema-DSL steps use it so the
   * profile is decided once, by `config.profile`.
   */
  readonly compile?: (
    kind: DialectKind,
    options: MigrationCompileOptions,
  ) => { readonly up: string; readonly down?: string }
}

export interface ModuleTable {
  readonly name: string
  /** Every table is tenant-scoped unless it is global reference data. */
  readonly tenantScoped: boolean
}

export type ScopedDbResolver = (ctx: Ctx) => Promise<ScopedDb>

/**
 * What a service factory receives. Factories run once per `Erp` and once per
 * `withTx` binding; the resolver is the only path to a database, so a service
 * can never reach outside its tenant or the host's transaction.
 */
export interface ModuleRuntime {
  readonly clock: Clock
  readonly config: ResolvedErpConfig
  readonly dialect: DialectKind
  /** Permission names merged from every installed module. */
  readonly permissions: readonly string[]
  /** Resolve the executor for a request's tenant (bound to the host transaction when inside `withTx`). */
  resolveDb(ctx: Ctx): Promise<ScopedDb>
  /**
   * Every installed module's service, by name — the late-bound registry that
   * lets one module call another inside the caller's transaction (documents
   * posting through the ledger, payments allocating against documents).
   * Populated during `createErp`/`withTx` construction: read it at method-call
   * time, never while a factory is still running.
   */
  readonly services: Readonly<Record<string, unknown>>
  /** Internal APIs by token id. Read through `useDeps`, at method-call time. */
  readonly internals: Readonly<Record<string, unknown>>
  /** Mandatory audit emission, in the caller's transaction. Cannot be disabled. */
  audit(ctx: Ctx, input: AuditAppendInput): Promise<void>
  /** Transactional outbox write, in the caller's transaction. */
  outbox(ctx: Ctx, input: OutboxAppendInput): Promise<void>
  /** Gapless, transactional number allocation. */
  readonly sequences: SequencePort
  /** Run a command or query through the kernel pipeline, permission-checked. */
  run<I, O>(operation: OperationDef<I, O>, ctx: Ctx, input: OperationInput<I>): Promise<O>
  /** Run without the permission check, for internal APIs. Still validated and audited. */
  runInternal<I, O>(operation: OperationDef<I, O>, ctx: Ctx, input: OperationInput<I>): Promise<O>
}

/**
 * What a caller may pass for an operation whose parsed input is `I`: the
 * same shape, except that an optional field may also be given as
 * `undefined`. The input schema drops it before the handler runs.
 */
export type OperationInput<I> = I extends object
  ? I extends readonly unknown[]
    ? I
    : { readonly [K in keyof I]: I[K] | (undefined extends I[K] ? undefined : never) }
  : I

export type ServiceFactory<R = unknown> = (runtime: ModuleRuntime) => R

/**
 * A module's public shape. Core, first-party packs and community packs all use
 * this one contract, which is why the core stays small. `S` maps service
 * names to their factories so `createErp` can type the flat service surface.
 */
export interface ModuleManifest<
  S extends Record<string, ServiceFactory> = Record<string, ServiceFactory>,
> {
  readonly id: string
  readonly version: string
  /** Module ids this module needs. Prefer `deps`, which also types the dependency. */
  readonly dependsOn?: readonly string[]
  /** Internal APIs this module calls. Implies a dependency on each provider. */
  readonly deps?: TokenMap
  /** Internal APIs this module supplies. */
  readonly provides?: readonly Provision[]
  /** Every command the module runs. Listed here so the kernel and `describe()` know it. */
  readonly commands?: readonly OperationDef[]
  /** Every query the module runs. */
  readonly queries?: readonly OperationDef[]
  readonly tables?: readonly ModuleTable[]
  readonly migrations?: readonly MigrationStep[]
  readonly services: S
  readonly emits?: readonly string[]
  /** Events this module consumes, from the outbox or through `on`. Each must be emitted by an installed module. */
  readonly listensTo?: readonly string[]
  /**
   * In-transaction handlers by event type, run right after the emitting
   * command records its audit and outbox entries. Every key must also be
   * in `listensTo`.
   */
  readonly on?: Readonly<Record<string, EventHandler>>
  readonly permissions?: readonly string[]
  readonly menu?: readonly MenuItem[]
}

export function defineModule<
  const S extends Record<string, ServiceFactory>,
  const M extends ModuleManifest<S>,
>(manifest: M): M {
  return manifest
}

function invalid(message: string, details?: Record<string, unknown>): ErpError {
  return new ErpError({
    code: knownErrorCodes.MODULE_INVALID,
    message,
    fix: 'Fix the module manifest before calling createErp.',
    ...(details === undefined ? {} : { details }),
  })
}

/**
 * Validate and order modules so dependencies come first. Stable for equal
 * ranks, so the same set of modules always produces the same order.
 */
export function sortModules(modules: readonly ModuleManifest[]): ModuleManifest[] {
  const byId = new Map<string, ModuleManifest>()
  for (const module of modules) {
    if (byId.has(module.id)) throw invalid(`Duplicate module id: ${module.id}`)
    byId.set(module.id, module)
  }

  const providerOf = new Map<string, string>()
  for (const module of modules) {
    for (const provision of module.provides ?? []) {
      const existing = providerOf.get(provision.token.id)
      if (existing !== undefined && existing !== module.id) {
        throw invalid(
          `Internal API ${provision.token.id} is provided by both ${existing} and ${module.id}.`,
        )
      }
      providerOf.set(provision.token.id, module.id)
    }
  }

  const remaining = new Map<string, Set<string>>()
  for (const module of modules) {
    const deps = new Set(module.dependsOn ?? [])
    for (const dependency of deps) {
      if (!byId.has(dependency)) {
        throw invalid(`Module ${module.id} depends on ${dependency}, which is not installed.`)
      }
    }
    for (const dependency of Object.values(module.deps ?? {})) {
      const provider = providerOf.get(dependency.id)
      if (provider === undefined) {
        throw invalid(
          `Module ${module.id} needs the ${dependency.id} internal API, which no installed module provides.`,
          { module: module.id, token: dependency.id },
        )
      }
      if (provider !== module.id) deps.add(provider)
    }
    remaining.set(module.id, deps)
  }

  const ordered: ModuleManifest[] = []
  const resolved = new Set<string>()

  while (remaining.size > 0) {
    const ready = modules.filter(
      (module) =>
        remaining.has(module.id) &&
        [...(remaining.get(module.id) ?? [])].every((dependency) => resolved.has(dependency)),
    )
    if (ready.length === 0) {
      throw invalid('Module dependency cycle detected.', { modules: [...remaining.keys()] })
    }
    for (const module of ready) {
      remaining.delete(module.id)
      resolved.add(module.id)
      ordered.push(module)
    }
  }

  return ordered
}

export function validateModules(modules: readonly ModuleManifest[]): void {
  const ordered = sortModules(modules)

  const tableOwners = new Map<string, string>()
  for (const module of ordered) {
    for (const table of module.tables ?? []) {
      const owner = tableOwners.get(table.name)
      if (owner !== undefined && owner !== module.id) {
        throw invalid(`Table ${table.name} is declared by both ${owner} and ${module.id}.`)
      }
      tableOwners.set(table.name, module.id)
    }
  }

  const emitted = new Set<string>()
  for (const module of ordered) {
    for (const event of module.emits ?? []) {
      if (emitted.has(event)) throw invalid(`Event ${event} is emitted by more than one module.`)
      emitted.add(event)
    }
  }
  for (const module of ordered) {
    const listened = new Set(module.listensTo ?? [])
    for (const event of Object.keys(module.on ?? {})) {
      if (!listened.has(event)) {
        throw invalid(`Module ${module.id} handles ${event} but does not list it in listensTo.`, {
          module: module.id,
          event,
        })
      }
    }
    for (const event of module.listensTo ?? []) {
      if (!emitted.has(event)) {
        throw invalid(`Module ${module.id} listens to ${event}, which no installed module emits.`, {
          module: module.id,
          event,
        })
      }
    }
  }

  const permissionOwners = new Map<string, string>()
  const serviceOwners = new Map<string, string>()
  for (const module of ordered) {
    for (const permission of module.permissions ?? []) {
      const owner = permissionOwners.get(permission)
      if (owner !== undefined && owner !== module.id) {
        throw invalid(`Permission ${permission} is declared by both ${owner} and ${module.id}.`)
      }
      permissionOwners.set(permission, module.id)
    }
    for (const service of Object.keys(module.services)) {
      if (RESERVED_SERVICE_NAMES.has(service)) {
        throw invalid(`Service name ${service} (module ${module.id}) collides with the Erp handle.`)
      }
      const owner = serviceOwners.get(service)
      if (owner !== undefined && owner !== module.id) {
        throw invalid(`Service ${service} is provided by both ${owner} and ${module.id}.`)
      }
      serviceOwners.set(service, module.id)
    }
  }
  validateOperations(ordered)
}

function validateOperations(ordered: readonly ModuleManifest[]): void {
  const declared = new Set(permissionRegistry(ordered))
  const owners = new Map<string, string>()
  for (const module of ordered) {
    for (const operation of [...(module.commands ?? []), ...(module.queries ?? [])]) {
      const owner = owners.get(operation.name)
      if (owner !== undefined) {
        throw invalid(`Operation ${operation.name} is declared by both ${owner} and ${module.id}.`)
      }
      owners.set(operation.name, module.id)
      if (!declared.has(operation.permission)) {
        throw invalid(
          `Operation ${operation.name} (module ${module.id}) requires permission ${operation.permission}, which no installed module declares.`,
          { operation: operation.name, permission: operation.permission },
        )
      }
    }
  }
}

const RESERVED_SERVICE_NAMES: ReadonlySet<string> = new Set([
  'modules',
  'permissions',
  'services',
  'dialect',
  'withTx',
  'describe',
  'migrate',
  'verify',
])

/** Merge the permission registry from installed modules, in module order. */
export function permissionRegistry(modules: readonly ModuleManifest[]): readonly string[] {
  const merged = new Set<string>()
  for (const module of modules) {
    for (const permission of module.permissions ?? []) merged.add(permission)
  }
  return [...merged]
}
