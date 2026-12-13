import { ErpError, invalidInput, knownErrorCodes } from '@pimacore/core'
import type { FieldDefinition, FieldType, NormalisedFieldValue } from './types'

/** Pure custom-field rules: validation, conversion and diffing. No I/O. */

export const FIELD_TYPES: readonly FieldType[] = [
  'text',
  'longtext',
  'number',
  'boolean',
  'date',
  'enum',
  'party',
]

/** Custom fields extend business records, never ledger tables. */
export function assertFieldableEntityType(entityType: string): void {
  if (entityType.startsWith('ledger_')) {
    throw invalidInput(
      `Custom fields cannot be attached to ledger tables (${entityType}).`,
      { entityType },
      'Attach the field to the business record instead (a document, party or item).',
    )
  }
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

/** Turn a stored value back into what callers set: string, bigint, boolean or null. */
export function denormalise(definition: FieldDefinition, value: NormalisedFieldValue): unknown {
  switch (definition.type) {
    case 'number':
      return value.valueNumber
    case 'boolean':
      return value.valueBool
    case 'date':
      return value.valueDate
    default:
      return value.valueText
  }
}

export function isEmpty(value: NormalisedFieldValue): boolean {
  return (
    value.valueText === null &&
    value.valueNumber === null &&
    value.valueBool === null &&
    value.valueDate === null
  )
}

/** Diff two denormalised value maps (primitives and bigints only). */
export function diffValues(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): Record<string, { from: unknown; to: unknown }> {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const key of [...keys].sort()) {
    const from = before[key] ?? null
    const to = after[key] ?? null
    if (!Object.is(from, to)) changes[key] = { from, to }
  }
  return changes
}
