import { ErpError, knownErrorCodes } from './errors'
import type { ModuleRuntime } from './module'
import type { AuditSink } from './ports'

/**
 * Module contracts. A module publishes a token for its internal
 * API; dependents declare it in `deps` and read it through `useDeps`.
 * Internal APIs run the same commands as the public ones but skip the
 * permission check: authorization happens once, at the public entry point.
 */

/** A typed handle for one module's internal API. `T` is phantom. */
export interface Token<T> {
  readonly id: string
  readonly __type?: T
}

export function token<T>(id: string): Token<T> {
  if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/.test(id)) {
    throw new ErpError({
      code: knownErrorCodes.MODULE_INVALID,
      message: `Token id ${JSON.stringify(id)} must be lower snake case.`,
      fix: 'Use the providing module id, e.g. token<LedgerInternal>("ledger").',
    })
  }
  return Object.freeze({ id })
}

/** A module's promise to supply the API behind a token. */
export interface Provision {
  readonly token: Token<unknown>
  readonly factory: (runtime: ModuleRuntime) => unknown
}

/** Bind a token to the factory that builds its API for each `Erp` binding. */
export function provide<T>(target: Token<T>, factory: (runtime: ModuleRuntime) => T): Provision {
  return { token: target, factory }
}

export type TokenMap = Readonly<Record<string, Token<unknown>>>

export type DepsOf<D extends TokenMap> = {
  readonly [K in keyof D]: D[K] extends Token<infer T> ? T : never
}

/**
 * The typed internal APIs a module declared in `deps`, resolved at call
 * time from the current binding, so they run inside the caller's
 * transaction. Read them in method bodies, never while a factory runs.
 */
export function useDeps<const D extends TokenMap>(runtime: ModuleRuntime, deps: D): DepsOf<D> {
  const out: Record<string, unknown> = {}
  for (const [key, dependency] of Object.entries(deps)) {
    Object.defineProperty(out, key, {
      enumerable: true,
      get: () => {
        const api = runtime.internals[dependency.id]
        if (api === undefined) {
          throw new ErpError({
            code: knownErrorCodes.MODULE_INVALID,
            message: `No installed module provides the ${dependency.id} internal API.`,
            fix: `Install the module that provides ${dependency.id}, and list its token in this module's deps.`,
            details: { token: dependency.id },
          })
        }
        return api
      },
    })
  }
  return out as DepsOf<D>
}

/**
 * An internal API that may be absent: the provider is an optional module
 * (settings, for example). Returns undefined when no installed module
 * provides it. Read it in method bodies, never while a factory runs.
 */
export function optionalDep<T>(runtime: ModuleRuntime, dependency: Token<T>): T | undefined {
  return runtime.internals[dependency.id] as T | undefined
}

/**
 * The audit sink the kernel writes every audit entry through. The audit
 * module provides it; core finds it by this token, so core never imports
 * the audit package. It is internal: hosts record their own events through
 * the audit module's permissioned `record` command.
 */
export const auditSinkToken: Token<AuditSink> = token<AuditSink>('audit')
