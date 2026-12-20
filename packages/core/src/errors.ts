export const knownErrorCodes = {
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_FOUND: 'NOT_FOUND',
  FORBIDDEN: 'FORBIDDEN',
  CONFLICT: 'CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  RETRYABLE_CONFLICT: 'RETRYABLE_CONFLICT',
  PERIOD_CLOSED: 'PERIOD_CLOSED',
  JOURNAL_UNBALANCED: 'JOURNAL_UNBALANCED',
  ACCOUNT_NOT_POSTABLE: 'ACCOUNT_NOT_POSTABLE',
  CURRENCY_UNKNOWN: 'CURRENCY_UNKNOWN',
  NEGATIVE_BALANCE: 'NEGATIVE_BALANCE',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  SCHEMA_OUTDATED: 'SCHEMA_OUTDATED',
  MIGRATION_FAILED: 'MIGRATION_FAILED',
  MIGRATION_CHECKSUM_MISMATCH: 'MIGRATION_CHECKSUM_MISMATCH',
  MODULE_INVALID: 'MODULE_INVALID',
  TRANSACTION_OWNED_BY_HOST: 'TRANSACTION_OWNED_BY_HOST',
  TRANSACTION_REQUIRED: 'TRANSACTION_REQUIRED',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
} as const

export type KnownErrorCode = (typeof knownErrorCodes)[keyof typeof knownErrorCodes]

/**
 * A stable machine code is a separate string so packs can add codes without
 * changing the core union.
 */
export type ErrorCode = KnownErrorCode | (string & {})

export interface ErpErrorInit {
  code: ErrorCode
  message: string
  /** What the caller should do next. Every error in this kit carries one. */
  fix?: string
  /** True when retrying the whole transaction can succeed. */
  retryable?: boolean
  details?: Record<string, unknown>
  cause?: unknown
}

export class ErpError extends Error {
  readonly code: ErrorCode
  readonly fix: string | undefined
  readonly retryable: boolean
  readonly details: Record<string, unknown> | undefined

  constructor(init: ErpErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'ErpError'
    this.code = init.code
    this.fix = init.fix
    this.retryable = init.retryable ?? false
    this.details = init.details
  }

  toJSON(): {
    code: ErrorCode
    message: string
    fix: string | undefined
    retryable: boolean
    details: Record<string, unknown> | undefined
  } {
    return {
      code: this.code,
      message: this.message,
      fix: this.fix,
      retryable: this.retryable,
      details: this.details,
    }
  }
}

export function isErpError(value: unknown): value is ErpError {
  return value instanceof ErpError
}

export function notImplemented(feature: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.NOT_IMPLEMENTED,
    message: `${feature} is not available in this version.`,
    fix: `Avoid ${feature}, or upgrade to a version that provides it.`,
  })
}

/**
 * An `INVALID_INPUT` error. `fix` defaults to a generic hint; pass a specific
 * one whenever the caller can be told exactly what to change.
 */
export function invalidInput(
  message: string,
  details?: Record<string, unknown>,
  fix = 'Correct the input and retry.',
): ErpError {
  return new ErpError({
    code: knownErrorCodes.INVALID_INPUT,
    message,
    fix,
    ...(details === undefined ? {} : { details }),
  })
}
