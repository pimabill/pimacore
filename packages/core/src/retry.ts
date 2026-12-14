import { ErpError, isErpError, knownErrorCodes } from './errors'

export interface RetryOptions {
  /** How many times to run the transaction in all. Default 4. */
  readonly attempts?: number
  /** Milliseconds to wait before the given retry (1 for the first). Default: a short, jittered backoff. */
  readonly delayMs?: (retry: number) => number
}

const defaultDelay = (retry: number) => 15 * retry + Math.random() * 25

/**
 * Runs a whole host transaction, and runs it again when PimaCore reports an
 * error with `retryable: true`, such as two requests racing on one
 * idempotency key. `transaction` must begin and finish the transaction
 * itself, so each attempt starts from scratch. Other errors are thrown at once.
 *
 * ```ts
 * await retryTransaction(() => db.transaction((tx) => erp.withTx(executor(tx)).payments.record(ctx, input)))
 * ```
 */
export async function retryTransaction<T>(
  transaction: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 4
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: `attempts must be a whole number of at least 1; got ${attempts}.`,
      fix: 'Pass attempts: 1 or more, or leave it out for the default of 4.',
    })
  }
  const delay = options.delayMs ?? defaultDelay
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction()
    } catch (error) {
      if (attempt >= attempts || !isErpError(error) || !error.retryable) throw error
      const wait = delay(attempt)
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}
