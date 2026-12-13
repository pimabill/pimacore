/**
 * An HTTP API for every PimaCore operation, on web-standard `Request` and
 * `Response`, with a generated OpenAPI 3.1 document.
 *
 * @module @pimacore/http
 */
export {
  createHttpHandler,
  type HttpHandler,
  type HttpHandlerOptions,
  type HttpTransaction,
} from './handler'
export { encodeJson } from './json'
export { buildOpenApi, type OpenApiOptions, operationId } from './openapi'
export { statusForCode } from './status'
