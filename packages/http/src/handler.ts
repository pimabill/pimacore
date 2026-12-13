import {
  type Ctx,
  type Erp,
  ErpError,
  isErpError,
  knownErrorCodes,
  type OperationDescription,
  type SqlExecutor,
} from '@pimacore/core'
import { encodeJson } from './json'
import { buildOpenApi, type OpenApiOptions } from './openapi'
import { statusForCode } from './status'

/** Runs `work` inside a transaction your application owns: commit on resolve, roll back on throw. */
export type HttpTransaction = <T>(work: (executor: SqlExecutor) => Promise<T>) => Promise<T>

export interface HttpHandlerOptions {
  /**
   * Builds the request context: tenant, actor and permissions. Authenticate
   * here. Throw an `ErpError` to choose the response; any other error is
   * answered with 401.
   */
  readonly context: (request: Request) => Ctx | Promise<Ctx>
  /**
   * Runs each command in a transaction your application opens, so a
   * command's writes commit together or not at all. Queries run without one.
   */
  readonly transaction: HttpTransaction
  /** Path prefix the handler is mounted at, e.g. `/api/erp`. Default: none. */
  readonly basePath?: string
  /**
   * Which operations to expose. Default: every public operation. Internal
   * operations are never exposed, whatever this returns.
   */
  readonly operations?: (operation: OperationDescription) => boolean
  /**
   * How many times a command is retried, in a fresh transaction, when it
   * fails with a retryable error such as a lost lock race. Default 2.
   */
  readonly retries?: number
  /** Largest accepted request body, in bytes. Default 1 MiB. */
  readonly maxBodyBytes?: number
  /** Fields for the generated OpenAPI document. */
  readonly openapi?: OpenApiOptions
  /**
   * Called with every error answered with a 5xx status, for logging. The
   * response itself never carries the original message.
   */
  readonly onError?: (error: unknown, request: Request) => void
}

/** A web-standard handler: mount it in any framework that speaks `Request` and `Response`. */
export type HttpHandler = (request: Request) => Promise<Response>

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(encodeJson(body), { status, headers: { ...JSON_HEADERS, ...headers } })
}

function failure(
  status: number,
  code: string,
  message: string,
  fix: string,
  extra: Record<string, string> = {},
): Response {
  return json(status, { error: { code, message, fix, retryable: false } }, extra)
}

function errorResponse(
  error: unknown,
  request: Request,
  onError: HttpHandlerOptions['onError'],
): Response {
  if (isErpError(error)) {
    const status = statusForCode(error.code)
    if (status >= 500) onError?.(error, request)
    const body = error.toJSON()
    return json(status, {
      error: {
        code: body.code,
        message: body.message,
        ...(body.fix === undefined ? {} : { fix: body.fix }),
        retryable: body.retryable,
        ...(body.details === undefined ? {} : { details: body.details }),
      },
    })
  }
  onError?.(error, request)
  return failure(
    500,
    'INTERNAL',
    'The server could not complete the request.',
    'Retry later. If it keeps failing, contact the operator with the time of the request.',
  )
}

function normaliseBase(basePath: string | undefined): string {
  if (basePath === undefined || basePath === '' || basePath === '/') return ''
  const leading = basePath.startsWith('/') ? basePath : `/${basePath}`
  return leading.endsWith('/') ? leading.slice(0, -1) : leading
}

async function readBody(request: Request, limit: number): Promise<unknown> {
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > limit) throw new BodyTooLarge()
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.byteLength > limit) throw new BodyTooLarge()
  if (bytes.byteLength === 0) return {}
  const text = new TextDecoder().decode(bytes)
  try {
    return JSON.parse(text) as unknown
  } catch (cause) {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: 'The request body is not valid JSON.',
      fix: 'Send the operation input as a JSON object.',
      cause,
    })
  }
}

class BodyTooLarge extends Error {}

/**
 * One HTTP handler for every exposed operation:
 *
 * - `POST {basePath}/{operation}` runs the operation with the JSON body as input;
 * - `GET {basePath}/operations` lists the exposed operations and their input schemas;
 * - `GET {basePath}/openapi.json` serves an OpenAPI 3.1 document for them.
 *
 * Input is validated by each operation's schema and permissions are checked
 * against the context, exactly as through the typed services.
 */
export function createHttpHandler(erp: Erp, options: HttpHandlerOptions): HttpHandler {
  const base = normaliseBase(options.basePath)
  const retries = Math.max(0, options.retries ?? 2)
  const maxBody = options.maxBodyBytes ?? 1024 * 1024
  const description = erp.describe()
  const exposed = description.operations.filter(
    (operation) => operation.internal !== true && (options.operations?.(operation) ?? true),
  )
  const byName = new Map(exposed.map((operation) => [operation.name, operation]))
  let openapi: Record<string, unknown> | undefined

  const runCommand = async (name: string, context: Ctx, input: unknown): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await options.transaction((executor) =>
          erp.withTx(executor).execute(name, context, input),
        )
      } catch (error) {
        if (!(isErpError(error) && error.retryable) || attempt >= retries) throw error
      }
    }
  }

  return async (request) => {
    const path = new URL(request.url).pathname
    if (base !== '' && path !== base && !path.startsWith(`${base}/`)) {
      return failure(
        404,
        knownErrorCodes.NOT_FOUND,
        'No route matches this path.',
        `Send requests under ${base}/.`,
      )
    }
    const route = decodeURIComponent(path.slice(base.length + 1))

    if (route === 'operations' || route === 'openapi.json') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return failure(
          405,
          'METHOD_NOT_ALLOWED',
          `${request.method} is not allowed here.`,
          'Use GET.',
          { allow: 'GET, HEAD' },
        )
      }
      if (route === 'operations') return json(200, { operations: exposed })
      openapi ??= buildOpenApi(description, exposed, options.openapi)
      return json(200, openapi)
    }

    const operation = byName.get(route)
    if (operation === undefined) {
      return failure(
        404,
        knownErrorCodes.NOT_FOUND,
        `No operation named ${JSON.stringify(route)} is exposed.`,
        `List the available operations with GET ${base}/operations.`,
      )
    }
    if (request.method !== 'POST') {
      return failure(
        405,
        'METHOD_NOT_ALLOWED',
        `${request.method} is not allowed here.`,
        'Use POST with a JSON body.',
        {
          allow: 'POST',
        },
      )
    }
    const type = request.headers.get('content-type')
    if (type !== null && !/^application\/([\w.+-]+\+)?json\b/i.test(type)) {
      return failure(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        `Content type ${type} is not accepted.`,
        'Send Content-Type: application/json.',
      )
    }

    let context: Ctx
    try {
      context = await options.context(request)
    } catch (error) {
      if (isErpError(error)) return errorResponse(error, request, options.onError)
      return failure(
        401,
        'UNAUTHENTICATED',
        'The request could not be authenticated.',
        'Send valid credentials.',
      )
    }

    try {
      const input = await readBody(request, maxBody)
      const result =
        operation.kind === 'command'
          ? await runCommand(operation.name, context, input)
          : await erp.execute(operation.name, context, input)
      return json(200, { data: result ?? null })
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return failure(
          413,
          'PAYLOAD_TOO_LARGE',
          `The request body is over ${maxBody} bytes.`,
          'Send a smaller body.',
        )
      }
      return errorResponse(error, request, options.onError)
    }
  }
}
