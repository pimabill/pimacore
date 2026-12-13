import { ErpError, knownErrorCodes } from '@pimacore/core'

export type FieldType = 'text' | 'longtext' | 'number' | 'boolean' | 'date' | 'enum' | 'party'

export const FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

/**
 * Custom fields are the lever that lets one kernel fit a school, a clinic and
 * a SaaS. They extend business records — never ledger tables.
 */
export interface FieldDefinition {
  readonly id: string
  readonly tenantId: string
  readonly entityType: string
  readonly key: string
  readonly label: string
  readonly type: FieldType
  readonly required: boolean
  readonly options: readonly string[] | null
  readonly maxLength: number | null
  /** For `number`: decimal places. Stored as a scaled bigint, never a float. */
  readonly scale: number
  readonly position: number
}

export interface NormalisedFieldValue {
  readonly valueText: string | null
  readonly valueNumber: bigint | null
  readonly valueBool: boolean | null
  readonly valueDate: string | null
}

const EMPTY: NormalisedFieldValue = {
  valueText: null,
  valueNumber: null,
  valueBool: null,
  valueDate: null,
}

function reject(definition: FieldDefinition, value: unknown, reason: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.INVALID_INPUT,
    message: `Field ${definition.key} ${reason}.`,
    fix: `Send a valid ${definition.type} for ${definition.key}, or clear it.`,
    details: { field: definition.key, type: definition.type, value: String(value) },
  })
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/** Validate and convert one value for storage. Throws with a fix, never guesses. */
export function normaliseFieldValue(
  definition: FieldDefinition,
  value: unknown,
): NormalisedFieldValue {
  if (value === null || value === undefined) {
    if (definition.required) throw reject(definition, value, 'is required')
    return EMPTY
  }

  switch (definition.type) {
    case 'text':
    case 'longtext': {
      if (typeof value !== 'string') throw reject(definition, value, 'must be a string')
      const limit = definition.maxLength ?? (definition.type === 'text' ? 255 : 20_000)
      if (value.length > limit)
        throw reject(definition, value, `must be at most ${limit} characters`)
      return { ...EMPTY, valueText: value }
    }
    case 'number': {
      const asString = typeof value === 'bigint' ? value.toString() : String(value)
      if (!/^-?\d+$/.test(asString)) throw reject(definition, value, 'must be an integer')
      return { ...EMPTY, valueNumber: BigInt(asString) }
    }
    case 'boolean': {
      if (typeof value !== 'boolean') throw reject(definition, value, 'must be true or false')
      return { ...EMPTY, valueBool: value }
    }
    case 'date': {
      if (typeof value !== 'string' || !isRealDate(value)) {
        throw reject(definition, value, 'must be a real date, YYYY-MM-DD')
      }
      return { ...EMPTY, valueDate: value }
    }
    case 'enum': {
      if (typeof value !== 'string' || !(definition.options ?? []).includes(value)) {
        throw reject(definition, value, `must be one of ${(definition.options ?? []).join(', ')}`)
      }
      return { ...EMPTY, valueText: value }
    }
    case 'party': {
      if (typeof value !== 'string' || value.length === 0) {
        throw reject(definition, value, 'must be a party id')
      }
      return { ...EMPTY, valueText: value }
    }
  }
}
