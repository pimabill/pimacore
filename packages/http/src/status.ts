import { type ErrorCode, knownErrorCodes } from '@pimacore/core'

/**
 * The HTTP status for an error code. The body always carries the stable
 * `code`; the status only groups codes the way HTTP clients expect.
 */
const STATUS: Readonly<Record<string, number>> = {
  [knownErrorCodes.INVALID_INPUT]: 400,
  [knownErrorCodes.FORBIDDEN]: 403,
  [knownErrorCodes.NOT_FOUND]: 404,
  [knownErrorCodes.CONFLICT]: 409,
  [knownErrorCodes.IDEMPOTENCY_CONFLICT]: 409,
  [knownErrorCodes.RETRYABLE_CONFLICT]: 409,
  [knownErrorCodes.APPROVAL_REQUIRED]: 409,
  [knownErrorCodes.PERIOD_CLOSED]: 422,
  [knownErrorCodes.JOURNAL_UNBALANCED]: 422,
  [knownErrorCodes.ACCOUNT_NOT_POSTABLE]: 422,
  [knownErrorCodes.CURRENCY_UNKNOWN]: 422,
  [knownErrorCodes.NEGATIVE_BALANCE]: 422,
  [knownErrorCodes.NOT_IMPLEMENTED]: 501,
  [knownErrorCodes.SCHEMA_OUTDATED]: 503,
}

/** Codes defined by packs are business-rule failures unless they say otherwise: 422. */
export function statusForCode(code: ErrorCode): number {
  return (
    STATUS[code] ??
    (code === knownErrorCodes.MODULE_INVALID ||
    code.startsWith('MIGRATION_') ||
    code === knownErrorCodes.TRANSACTION_OWNED_BY_HOST
      ? 500
      : 422)
  )
}
