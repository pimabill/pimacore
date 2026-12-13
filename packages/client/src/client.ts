import { type CurrencyRegistry, ErpError, type OperationDescription } from '@pimacore/core'
import { encode, revive, type Wire } from './wire'

/** The shape every operation map has: `PimaCoreOperations`, a module's, or your own. */
export type OperationMap = {
  readonly [name: string]: {
    readonly kind: 'command' | 'query'
    readonly input: unknown
    readonly output: unknown
  }
}

/** Names in `Ops` of the given kind. */
export type OperationName<Ops, K extends 'command' | 'query' = 'command' | 'query'> = {
  [N in keyof Ops & string]: Ops[N] extends { readonly kind: K } ? N : never
}[keyof Ops & string]

export type InputOf<Ops, N extends keyof Ops> = Ops[N] extends { readonly input: infer I }
  ? I
  : never
export type OutputOf<Ops, N extends keyof Ops> = Ops[N] extends { readonly output: infer O }
  ? Wire<O>
  : never

// Derived from the runtime's own types, so the package needs neither DOM lib nor Node types.
type HeadersInit = NonNullable<ConstructorParameters<typeof Headers>[0]>
type RequestCredentials = NonNullable<RequestInit['credentials']>

type HeadersSource = HeadersInit | (() => HeadersInit | Promise<HeadersInit>)

export interface ClientOptions {
  /** Where the HTTP handler is mounted, e.g. `/api/erp` or `https://example.com/api/erp`. */
  readonly baseUrl: string
  /** Sent with every request; a function is called per request, e.g. for a fresh token. */
  readonly headers?: HeadersSource
  /** `fetch` to use. Defaults to the global one. */
  readonly fetch?: typeof fetch
  /** Passed to `fetch`, e.g. `'include'` for cookie sessions on another origin. */
  readonly credentials?: RequestCredentials
  /** For currencies the server registered beyond ISO 4217, so `Money` can be rebuilt. */
  readonly currencies?: CurrencyRegistry
}

export interface CallOptions {
  readonly signal?: AbortSignal
  /** Added to this request only. */
  readonly headers?: HeadersInit
}

/** Operations whose input has no required field may be called without one. */
export type RunArgs<I> =
  Record<never, never> extends I
    ? [input?: I, options?: CallOptions]
    : [input: I, options?: CallOptions]

export interface PimaCoreClient<Ops extends OperationMap> {
  /**
   * Run an operation by name. The result is typed from the operation; a
   * failure throws the server's `ErpError`, with the same `code`, `fix` and
   * `retryable`.
   */
  run<N extends keyof Ops & string>(
    name: N,
    ...args: RunArgs<InputOf<Ops, N>>
  ): Promise<OutputOf<Ops, N>>
  /** The operations the server exposes, with their input JSON Schemas. */
  operations(options?: CallOptions): Promise<OperationDescription[]>
}

/** Codes the client itself raises, when the server's answer never arrived or was not PimaCore's. */
export const clientErrorCodes = {
  NETWORK_ERROR: 'NETWORK_ERROR',
  BAD_RESPONSE: 'BAD_RESPONSE',
} as const

function joinUrl(base: string, path: string): string {
  return `${base.endsWith('/') ? base.slice(0, -1) : base}/${path}`
}

async function resolveHeaders(source: HeadersSource | undefined): Promise<HeadersInit> {
  if (source === undefined) return {}
  return typeof source === 'function' ? source() : source
}

/**
 * A client for the HTTP API from `@pimacore/http`. Runs in browsers, React
 * Native, edge runtimes and Node.
 *
 * ```ts
 * import type { PimaCoreOperations } from 'pimacore'
 * const erp = createClient<PimaCoreOperations>({ baseUrl: '/api/erp' })
 * const sheet = await erp.run('ledger.report.balance_sheet', { asOf: '2026-03-31', currency: 'UGX' })
 * ```
 */
export function createClient<Ops extends OperationMap>(
  options: ClientOptions,
): PimaCoreClient<Ops> {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)

  const request = async (
    method: 'GET' | 'POST',
    path: string,
    body: string | undefined,
    call: CallOptions | undefined,
  ): Promise<unknown> => {
    const headers = new Headers(await resolveHeaders(options.headers))
    for (const [key, value] of new Headers(call?.headers ?? {})) headers.set(key, value)
    headers.set('accept', 'application/json')
    if (body !== undefined) headers.set('content-type', 'application/json')

    let response: Response
    try {
      response = await doFetch(joinUrl(options.baseUrl, path), {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        ...(call?.signal === undefined ? {} : { signal: call.signal }),
        ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      })
    } catch (cause) {
      if (call?.signal?.aborted === true) throw cause
      throw new ErpError({
        code: clientErrorCodes.NETWORK_ERROR,
        message: 'The request did not reach the server.',
        fix: 'Check the connection and the baseUrl, then retry.',
        retryable: true,
        details: { url: joinUrl(options.baseUrl, path) },
        cause,
      })
    }

    let parsed: unknown
    try {
      parsed = await response.json()
    } catch (cause) {
      throw new ErpError({
        code: clientErrorCodes.BAD_RESPONSE,
        message: `The server answered ${response.status} without a JSON body.`,
        fix: 'Check that baseUrl points at the PimaCore HTTP handler, and that no proxy rewrites its responses.',
        retryable: response.status >= 500,
        details: { status: response.status },
        cause,
      })
    }

    if (!response.ok) {
      const error = (parsed as { error?: Record<string, unknown> } | null)?.error
      if (error === undefined || typeof error.code !== 'string') {
        throw new ErpError({
          code: clientErrorCodes.BAD_RESPONSE,
          message: `The server answered ${response.status} without a PimaCore error.`,
          fix: 'Check that baseUrl points at the PimaCore HTTP handler.',
          retryable: response.status >= 500,
          details: { status: response.status },
        })
      }
      throw new ErpError({
        code: error.code,
        message:
          typeof error.message === 'string'
            ? error.message
            : `Request failed (${response.status}).`,
        ...(typeof error.fix === 'string' ? { fix: error.fix } : {}),
        retryable: error.retryable === true,
        details: {
          ...(typeof error.details === 'object' && error.details !== null
            ? (error.details as Record<string, unknown>)
            : {}),
          status: response.status,
        },
      })
    }
    return parsed
  }

  return {
    async run(name, ...args) {
      const [input, call] = args
      const body = (await request('POST', name, encode(input ?? {}), call)) as { data?: unknown }
      return revive(body.data ?? null, options.currencies) as never
    },
    async operations(call) {
      const body = (await request('GET', 'operations', undefined, call)) as {
        operations: OperationDescription[]
      }
      return body.operations
    },
  }
}
