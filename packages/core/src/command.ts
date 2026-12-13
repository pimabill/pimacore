import { withSavepoint } from './atomic'
import { assertPermission, type Ctx } from './ctx'
import { ErpError, knownErrorCodes } from './errors'
import type { ModuleRuntime, OperationInput } from './module'
import type { AuditAppendInput, OutboxAppendInput } from './ports'
import type { Schema } from './schema-builder'

/**
 * Commands and queries. A command is the only way a module
 * mutates state: the kernel pipeline runs the permission check, input
 * validation, the handler, audit and event dispatch, in that order, inside
 * one savepoint. A command that records no audit entry, and does not
 * declare itself unchanged, fails: every change is audited by construction.
 */

const OPERATION_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/

/** What a command handler can do besides its own SQL. */
export interface CommandContext {
  readonly ctx: Ctx
  readonly runtime: ModuleRuntime
  /** Record an audit entry. Entries are written in order once the handler succeeds. */
  audit(entry: AuditAppendInput): void
  /** Emit a domain event. Events go to the outbox, after audit, once the handler succeeds. */
  emit(event: OutboxAppendInput): void
  /**
   * Declare that this invocation wrote nothing (an idempotent replay, a
   * no-op transition). The only legitimate way to finish without audit.
   */
  unchanged(reason: string): void
}

export interface QueryContext {
  readonly ctx: Ctx
  readonly runtime: ModuleRuntime
}

interface OperationBase<I, N extends string, X extends boolean> {
  /** `module.action`, e.g. `ledger.journal.post`. Unique across installed modules. */
  readonly name: N
  /** Checked on public calls; internal calls between modules skip it. Must be declared by a module. */
  readonly permission: string
  readonly input: Schema<I>
  /** One sentence for `describe()`, generated docs and agents. */
  readonly description: string
  /**
   * Only other modules may run it, through their internal API
   * (`runtime.runInternal`). A public call is refused, and `describe()`
   * marks it so generated HTTP and agent surfaces leave it out.
   */
  readonly internal?: X
}

// `handler` is declared as a method, not a function-typed property, so a
// typed `CommandDef<{ by: number }, number>` is assignable to the erased
// `OperationDef` that manifests list. That is sound here because the
// pipeline only ever calls a handler with the output of its own `input`
// schema.
export interface CommandDef<
  I = unknown,
  O = unknown,
  N extends string = string,
  X extends boolean = boolean,
> extends OperationBase<I, N, X> {
  readonly kind: 'command'
  /**
   * Only for commands whose sole writes are audit-trail integrity records
   * that `audit.verify` checks (an anchor, an event recorded directly).
   * Auditing them again would be circular. The reason is listed in
   * `describe()`. Every other command must audit or declare itself unchanged.
   */
  readonly selfAudited?: string
  handler(cx: CommandContext, input: I): Promise<O>
}

export interface QueryDef<
  I = unknown,
  O = unknown,
  N extends string = string,
  X extends boolean = boolean,
> extends OperationBase<I, N, X> {
  readonly kind: 'query'
  handler(cx: QueryContext, input: I): Promise<O>
}

export type OperationDef<I = unknown, O = unknown> = CommandDef<I, O> | QueryDef<I, O>

/** One public operation's types, as a client sees them. */
export interface OperationTypes<K extends 'command' | 'query', I, O> {
  readonly kind: K
  /** What a caller passes. */
  readonly input: OperationInput<I>
  /** What the operation returns. */
  readonly output: O
}

/**
 * The public operations among `D` (a union of definitions), keyed by name.
 * Internal operations are left out. Modules export theirs, e.g.
 * `LedgerOperations`, for typed clients:
 *
 * ```ts
 * export type LedgerOperations = PublicOperations<(typeof ledgerCommands)[number] | (typeof ledgerQueries)[number]>
 * ```
 */
export type PublicOperations<D> = {
  [Def in D as Def extends { readonly internal?: true }
    ? never
    : Def extends { readonly name: infer N extends string }
      ? N
      : never]: Def extends CommandDef<infer I, infer O, string, boolean>
    ? OperationTypes<'command', I, O>
    : Def extends QueryDef<infer I, infer O, string, boolean>
      ? OperationTypes<'query', I, O>
      : never
}

function assertName(name: string): void {
  if (!OPERATION_NAME.test(name)) {
    throw new ErpError({
      code: knownErrorCodes.MODULE_INVALID,
      message: `Operation name ${JSON.stringify(name)} is not of the form module.action.`,
      fix: 'Name operations in lower snake case segments, e.g. ledger.journal.post.',
    })
  }
}

export function defineCommand<
  I,
  O,
  const N extends string = string,
  const X extends boolean = false,
>(def: Omit<CommandDef<I, O, N, X>, 'kind'>): CommandDef<I, O, N, X> {
  assertName(def.name)
  return Object.freeze({ ...def, kind: 'command' as const })
}

export function defineQuery<I, O, const N extends string = string, const X extends boolean = false>(
  def: Omit<QueryDef<I, O, N, X>, 'kind'>,
): QueryDef<I, O, N, X> {
  assertName(def.name)
  return Object.freeze({ ...def, kind: 'query' as const })
}

export interface RunOptions {
  /** Internal call from another module: skip the permission check. */
  readonly trusted: boolean
}

/**
 * Reacts to a domain event inside the transaction of the command that
 * emitted it. It gets its own audit and emit, under the same rule as a
 * command: it must record an audit entry or call `cx.unchanged(reason)`.
 * Throwing aborts the emitting command. For work that may run later or
 * outside the database, consume the outbox instead.
 */
export type EventHandler = (cx: CommandContext, event: OutboxAppendInput) => Promise<void>

/** What the kernel pipeline needs from the installed modules. */
export interface Pipeline {
  /** Every operation an installed module declared. */
  readonly registered: ReadonlySet<OperationDef>
  /** In-transaction event handlers by event type, in module install order. */
  readonly handlers: ReadonlyMap<
    string,
    readonly { readonly module: string; readonly handle: EventHandler }[]
  >
}

/** How deep handlers may trigger further handlers before the chain is refused as a loop. */
export const MAX_EVENT_DEPTH = 8

interface Collector {
  readonly cx: CommandContext
  readonly audits: AuditAppendInput[]
  readonly events: OutboxAppendInput[]
  /** Enforce the audit-or-unchanged rule for what `label` recorded. */
  check(label: string, selfAudited?: string): void
}

function collector(ctx: Ctx, runtime: ModuleRuntime): Collector {
  const audits: AuditAppendInput[] = []
  const events: OutboxAppendInput[] = []
  let unchangedReason: string | undefined
  return {
    audits,
    events,
    cx: {
      ctx,
      runtime,
      audit: (entry) => {
        audits.push(entry)
      },
      emit: (event) => {
        events.push(event)
      },
      unchanged: (reason) => {
        unchangedReason = reason
      },
    },
    check(label, selfAudited) {
      if (unchangedReason !== undefined && (audits.length > 0 || events.length > 0)) {
        throw new ErpError({
          code: knownErrorCodes.MODULE_INVALID,
          message: `${label} declared itself unchanged (${unchangedReason}) but recorded audit or events.`,
          fix: 'Call cx.unchanged only on paths that write nothing.',
          details: { operation: label },
        })
      }
      if (audits.length === 0 && unchangedReason === undefined && selfAudited === undefined) {
        throw new ErpError({
          code: knownErrorCodes.MODULE_INVALID,
          message: `${label} completed without recording an audit entry.`,
          fix: 'Call cx.audit(...) for the change it makes, or cx.unchanged(reason) on a path that writes nothing.',
          details: { operation: label },
        })
      }
    },
  }
}

/**
 * Write what a command or handler recorded: audit entries, then outbox
 * events, then run the handlers listening to those events, whose own
 * records are flushed the same way.
 */
async function flush(
  runtime: ModuleRuntime,
  pipeline: Pipeline,
  ctx: Ctx,
  recorded: Pick<Collector, 'audits' | 'events'>,
  depth: number,
): Promise<void> {
  for (const entry of recorded.audits) await runtime.audit(ctx, entry)
  for (const event of recorded.events) await runtime.outbox(ctx, event)
  for (const event of recorded.events) {
    for (const handler of pipeline.handlers.get(event.type) ?? []) {
      if (depth >= MAX_EVENT_DEPTH) {
        throw new ErpError({
          code: knownErrorCodes.MODULE_INVALID,
          message: `Event handlers nested more than ${MAX_EVENT_DEPTH} deep at ${event.type} (${handler.module}).`,
          fix: 'Break the cycle: a handler is emitting an event that leads back to itself.',
          details: { event: event.type, module: handler.module },
        })
      }
      const sub = collector(ctx, runtime)
      await handler.handle(sub.cx, event)
      sub.check(`The ${handler.module} handler for ${event.type}`)
      await flush(runtime, pipeline, ctx, sub, depth + 1)
    }
  }
}

/**
 * The kernel pipeline. `pipeline.registered` holds every operation an
 * installed module declared, so an operation missing from its manifest
 * (and therefore from `describe()`) cannot run.
 */
export async function runOperation<I, O>(
  runtime: ModuleRuntime,
  pipeline: Pipeline,
  def: OperationDef<I, O>,
  ctx: Ctx,
  rawInput: unknown,
  options: RunOptions,
): Promise<O> {
  if (!pipeline.registered.has(def as OperationDef)) {
    throw new ErpError({
      code: knownErrorCodes.MODULE_INVALID,
      message: `Operation ${def.name} is not declared by any installed module.`,
      fix: 'List the command or query in its module manifest (commands/queries) so the kernel and describe() know it.',
      details: { operation: def.name },
    })
  }
  if (!options.trusted) {
    if (def.internal === true) {
      throw new ErpError({
        code: knownErrorCodes.FORBIDDEN,
        message: `Operation ${def.name} is internal to its module and cannot be called directly.`,
        fix: "Call the public operation that uses it, or reach it through the providing module's internal API from another module.",
        details: { operation: def.name },
      })
    }
    assertPermission(ctx, def.permission)
  }
  const input = def.input.parse(rawInput)

  if (def.kind === 'query') return def.handler({ ctx, runtime }, input)

  const { executor } = await runtime.resolveDb(ctx)
  return withSavepoint(executor, async () => {
    const recorded = collector(ctx, runtime)
    const result = await def.handler(recorded.cx, input)
    recorded.check(`Command ${def.name}`, def.selfAudited)
    await flush(runtime, pipeline, ctx, recorded, 0)
    return result
  })
}
