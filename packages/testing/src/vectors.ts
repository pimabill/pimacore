import { ErpError, knownErrorCodes } from '@pimacore/core'

export type VectorAmount = number | string

export interface VectorLine {
  readonly account: string
  readonly debit?: VectorAmount
  readonly credit?: VectorAmount
}

export interface VectorPostStep {
  readonly op: 'post'
  readonly key: string
  readonly lines: readonly VectorLine[]
  /** `YYYY-MM-DD`; defaults to mid-year of the vector's first period year (2026). */
  readonly occurredOn?: string
  readonly expect?: 'posted' | 'replayed'
}

export interface VectorReverseStep {
  readonly op: 'reverse'
  /** The idempotency key of the journal to reverse. */
  readonly of: string
  readonly key: string
  readonly occurredOn?: string
}

export interface VectorClosePeriodStep {
  readonly op: 'close-period'
  readonly period: string
}

export interface VectorReopenPeriodStep {
  readonly op: 'reopen-period'
  readonly period: string
}

export type VectorStep =
  | VectorPostStep
  | VectorReverseStep
  | VectorClosePeriodStep
  | VectorReopenPeriodStep

export interface Vector {
  readonly name: string
  readonly currency: string
  readonly steps: readonly VectorStep[]
  readonly expect?: {
    readonly balances?: Readonly<Record<string, VectorAmount>>
    readonly journals?: number
  }
}

/**
 * Vectors are plain data on purpose: a Go or Python port can run the same file
 * without any TypeScript. `parseVector` fails loudly on a malformed vector
 * rather than skipping assertions.
 */
export function parseVector(json: string): Vector {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (cause) {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: 'Vector is not valid JSON.',
      fix: 'Check the file for a trailing comma or a missing brace.',
      cause,
    })
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw invalid('Vector must be an object.')
  }
  const vector = parsed as Partial<Vector>
  if (typeof vector.name !== 'string' || vector.name.length === 0) {
    throw invalid('Vector needs a name.')
  }
  if (typeof vector.currency !== 'string' || !/^[A-Z]{3}$/.test(vector.currency)) {
    throw invalid(`Vector ${vector.name} needs a three-letter currency.`)
  }
  if (!Array.isArray(vector.steps) || vector.steps.length === 0) {
    throw invalid(`Vector ${vector.name} needs at least one step.`)
  }
  return vector as Vector
}

function invalid(message: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.INVALID_INPUT,
    message,
    fix: 'Fix the vector definition and run it again.',
  })
}
