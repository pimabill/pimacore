import {
  defineCommand,
  defineQuery,
  ErpError,
  invalidInput,
  knownErrorCodes,
  newId,
  type PublicOperations,
  s,
} from '@pimacore/core'
import { isUniqueViolation } from '@pimacore/storage'
import {
  assertFieldableEntityType,
  denormalise,
  diffValues,
  FIELD_TYPES,
  isEmpty,
  normaliseFieldValue,
} from './domain'
import { type FieldDefinitionRow, FieldsStore, rowToDefinition, rowToValue } from './store'
import {
  FIELD_KEY_PATTERN,
  type FieldDefinition,
  type FieldType,
  type NormalisedFieldValue,
} from './types'

const entityType = s.string({ min: 1, max: 64 }).describe('The record type, e.g. party.')

/** A field value as callers send it: a string, integer, boolean or null (to clear). */
const fieldValue = s.custom<string | number | bigint | boolean | null>(
  { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'boolean' }, { type: 'null' }] },
  (value, invalid) => {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      typeof value === 'boolean'
    ) {
      return value
    }
    return invalid('must be a string, integer, boolean or null')
  },
)

export const defineField = defineCommand({
  name: 'fields.definition.create',
  permission: 'fields.define',
  description: 'Define a typed custom field on a record type for this tenant.',
  input: s.object({
    entityType,
    key: s.string({ min: 1, max: 64, pattern: FIELD_KEY_PATTERN }),
    label: s.string({ min: 1, max: 255 }),
    type: s.enum(FIELD_TYPES as readonly [FieldType, ...FieldType[]]),
    required: s.boolean().optional(),
    options: s
      .array(s.string({ min: 1, max: 255 }))
      .nullable()
      .optional(),
    maxLength: s.integer({ min: 1, max: 20_000 }).nullable().optional(),
    scale: s.integer({ min: 0, max: 18 }).optional(),
    position: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<FieldDefinition> {
    assertFieldableEntityType(input.entityType)
    const options = input.options ?? null
    if (input.type === 'enum' && (options === null || options.length === 0)) {
      throw invalidInput('An enum field needs at least one option.', { key: input.key })
    }
    const store = await FieldsStore.open(cx.runtime, cx.ctx)
    const conflict = (): ErpError =>
      new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Field ${input.key} already exists on ${input.entityType}.`,
        fix: 'Pick a different key, or keep the existing definition.',
        details: { entityType: input.entityType, key: input.key },
      })
    if ((await store.definition(input.entityType, input.key)) !== undefined) throw conflict()
    const row: FieldDefinitionRow = {
      tenant_id: store.tenantId,
      id: newId(cx.runtime.clock.now().getTime()),
      entity_type: input.entityType,
      key: input.key,
      label: input.label,
      type: input.type,
      required: input.required ?? false,
      options_json: options === null ? null : JSON.stringify(options),
      max_length:
        input.maxLength === null || input.maxLength === undefined ? null : BigInt(input.maxLength),
      scale: BigInt(input.scale ?? 0),
      sort_order: BigInt(input.position ?? 0),
    }
    try {
      await store.table('field_definition').insert(row)
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict()
      throw error
    }
    cx.audit({
      action: 'field.defined',
      entityType: 'field_definition',
      entityId: row.id,
      changes: {
        entity_type: { from: null, to: input.entityType },
        key: { from: null, to: input.key },
        type: { from: null, to: input.type },
        required: { from: null, to: row.required },
      },
    })
    cx.emit({
      type: 'field.defined',
      payload: { fieldId: row.id, entityType: input.entityType, key: input.key, type: input.type },
      aggregateType: 'field_definition',
      aggregateId: row.id,
    })
    return rowToDefinition(row)
  },
})

export const setFieldValues = defineCommand({
  name: 'fields.values.set',
  permission: 'fields.write',
  description:
    'Set custom field values on one record. Only declared fields are accepted; null clears a value.',
  input: s.object({
    entityType,
    entityId: s.string({ min: 1, max: 191 }),
    values: s.record(fieldValue),
  }),
  async handler(cx, input): Promise<Readonly<Record<string, unknown>>> {
    assertFieldableEntityType(input.entityType)
    const store = await FieldsStore.open(cx.runtime, cx.ctx)
    const definitions = await store.definitions(input.entityType)
    const byKey = new Map(definitions.map((definition) => [definition.key, definition]))

    // Validate everything before writing anything: a bad value must leave
    // neither a partial write nor an audit event behind.
    const normalised = new Map<string, NormalisedFieldValue>()
    for (const [key, value] of Object.entries(input.values)) {
      const definition = byKey.get(key)
      if (definition === undefined) {
        throw invalidInput(
          `No field ${key} is defined on ${input.entityType}; refusing to store an undeclared value.`,
          { entityType: input.entityType, key },
          `Define the field first with fields.definition.create, or remove ${key}.`,
        )
      }
      normalised.set(key, normaliseFieldValue(definition, value))
    }

    const before = currentValues(definitions, await store.values(input.entityType, input.entityId))
    const after: Record<string, unknown> = { ...before }
    for (const [key, value] of normalised) {
      const definition = byKey.get(key)
      if (definition === undefined) continue
      const denormalised = denormalise(definition, value)
      if (denormalised === null) delete after[key]
      else after[key] = denormalised
    }
    for (const definition of definitions) {
      if (definition.required && after[definition.key] === undefined) {
        throw invalidInput(
          `Field ${definition.key} is required on ${input.entityType} and has no value.`,
          { entityType: input.entityType, key: definition.key, entityId: input.entityId },
        )
      }
    }

    const changes = diffValues(before, after)
    if (Object.keys(changes).length === 0) {
      cx.unchanged('values already set')
      return after
    }
    for (const [key, value] of normalised) {
      await store.putValue(input.entityType, input.entityId, key, value, isEmpty(value))
    }
    cx.audit({
      action: 'field.values.changed',
      entityType: input.entityType,
      entityId: input.entityId,
      changes,
    })
    cx.emit({
      type: 'field.values.changed',
      payload: {
        entityType: input.entityType,
        entityId: input.entityId,
        keys: Object.keys(changes),
      },
      aggregateType: input.entityType,
      aggregateId: input.entityId,
    })
    return after
  },
})

function currentValues(
  definitions: readonly FieldDefinition[],
  rows: Awaited<ReturnType<FieldsStore['values']>>,
): Record<string, unknown> {
  const byKey = new Map(definitions.map((definition) => [definition.key, definition]))
  const out: Record<string, unknown> = {}
  for (const row of rows) {
    const definition = byKey.get(row.field_key)
    if (definition !== undefined) out[row.field_key] = denormalise(definition, rowToValue(row))
  }
  return out
}

export const listFieldDefinitions = defineQuery({
  name: 'fields.definition.list',
  permission: 'fields.read',
  description: 'The custom fields defined on a record type, in display order.',
  input: s.object({ entityType }),
  async handler(cx, input): Promise<FieldDefinition[]> {
    assertFieldableEntityType(input.entityType)
    const store = await FieldsStore.open(cx.runtime, cx.ctx)
    return store.definitions(input.entityType)
  },
})

export const getFieldValues = defineQuery({
  name: 'fields.values.get',
  permission: 'fields.read',
  description: "One record's custom field values, keyed by field.",
  input: s.object({ entityType, entityId: s.string({ min: 1, max: 191 }) }),
  async handler(cx, input): Promise<Readonly<Record<string, unknown>>> {
    assertFieldableEntityType(input.entityType)
    const store = await FieldsStore.open(cx.runtime, cx.ctx)
    return currentValues(
      await store.definitions(input.entityType),
      await store.values(input.entityType, input.entityId),
    )
  },
})

export const fieldsCommands = [defineField, setFieldValues] as const
export const fieldsQueries = [listFieldDefinitions, getFieldValues] as const

/** The fields module's public operations by name, with their input and result types, for typed clients. */
export type FieldsOperations = PublicOperations<
  (typeof fieldsCommands)[number] | (typeof fieldsQueries)[number]
>
