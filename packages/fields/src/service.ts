import {
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  newId,
} from '@pimacore/core'
import {
  engineForKind,
  isUniqueViolation,
  type Kysely,
  kyselyFor,
  scopedTable,
  tableMigrations,
  toBigIntValue,
  toBoolValue,
  toNullableBigInt,
  toNullableBool,
  toNullableString,
} from '@pimacore/storage'
import { fieldsTables } from './schema'
import {
  FIELD_KEY_PATTERN,
  type FieldDefinition,
  type FieldType,
  type NormalisedFieldValue,
  normaliseFieldValue,
} from './types'

export interface FieldDefinitionRow {
  tenant_id: string
  id: string
  entity_type: string
  key: string
  label: string
  type: string
  required: boolean
  options_json: string | null
  max_length: bigint | null
  scale: bigint
  sort_order: bigint
}

export interface FieldValueRow {
  tenant_id: string
  entity_type: string
  entity_id: string
  field_key: string
  value_text: string | null
  value_number: bigint | null
  value_bool: boolean | null
  value_date: string | null
}

export interface FieldsDatabase {
  field_definition: FieldDefinitionRow
  field_value: FieldValueRow
}

export interface DefineFieldInput {
  readonly entityType: string
  readonly key: string
  readonly label: string
  readonly type: FieldType
  readonly required?: boolean
  readonly options?: readonly string[] | null
  readonly maxLength?: number | null
  readonly scale?: number
  readonly position?: number
}

export interface FieldsService {
  defineField(ctx: Ctx, input: DefineFieldInput): Promise<FieldDefinition>
  listDefinitions(ctx: Ctx, entityType: string): Promise<readonly FieldDefinition[]>
  getValues(
    ctx: Ctx,
    entityType: string,
    entityId: string,
  ): Promise<Readonly<Record<string, unknown>>>
  setValues(
    ctx: Ctx,
    entityType: string,
    entityId: string,
    values: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, unknown>>>
}

const FIELD_TYPES: readonly FieldType[] = [
  'text',
  'longtext',
  'number',
  'boolean',
  'date',
  'enum',
  'party',
]

/** Custom fields extend business records — never ledger tables. */
export function assertFieldableEntityType(entityType: string): void {
  if (entityType.startsWith('ledger_')) {
    throw invalidInput(`Custom fields cannot be attached to ledger tables (${entityType}).`, {
      entityType,
    })
  }
}

function rowToDefinition(row: FieldDefinitionRow, tenantId: string): FieldDefinition {
  return {
    id: row.id,
    tenantId,
    entityType: row.entity_type,
    key: row.key,
    label: row.label,
    type: row.type as FieldType,
    required: toBoolValue(row.required),
    options: row.options_json === null ? null : (JSON.parse(row.options_json) as string[]),
    maxLength:
      toNullableBigInt(row.max_length) === null ? null : Number(toNullableBigInt(row.max_length)),
    scale: Number(toBigIntValue(row.scale)),
    position: Number(toBigIntValue(row.sort_order)),
  }
}

function denormalise(
  definition: FieldDefinition,
  value: NormalisedFieldValue | FieldValueRow,
): unknown {
  const number =
    'valueNumber' in value
      ? value.valueNumber
      : toNullableBigInt((value as FieldValueRow).value_number)
  const bool =
    'valueBool' in value ? value.valueBool : toNullableBool((value as FieldValueRow).value_bool)
  switch (definition.type) {
    case 'number':
      return number ?? null
    case 'boolean':
      return bool ?? null
    case 'date':
      return 'valueDate' in value ? value.valueDate : (value as FieldValueRow).value_date
    default:
      return 'valueText' in value ? value.valueText : (value as FieldValueRow).value_text
  }
}

/** Diff two denormalised value maps (primitives and bigints only). */
function diffValues(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): Record<string, { from: unknown; to: unknown }> {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const key of keys) {
    const from = before[key] ?? null
    const to = after[key] ?? null
    if (!Object.is(from, to)) changes[key] = { from, to }
  }
  return changes
}

export function createFieldsService(runtime: ModuleRuntime): FieldsService {
  const engine = engineForKind(runtime.dialect)
  // Per-instance definitions cache, keyed tenant+entity. Writes through this
  // instance invalidate immediately; other instances converge on restart.
  // Definitions are tenant configuration: rarely written, constantly read.
  const cache = new Map<string, readonly FieldDefinition[]>()

  const dbOf = async (ctx: Ctx): Promise<{ db: Kysely<FieldsDatabase>; tenantId: string }> => {
    const scoped = await runtime.resolveDb(ctx)
    return { db: kyselyFor<FieldsDatabase>(scoped, engine), tenantId: scoped.tenantId }
  }

  async function loadDefinitions(
    db: Kysely<FieldsDatabase>,
    tenantId: string,
    entityType: string,
  ): Promise<readonly FieldDefinition[]> {
    const cacheKey = `${tenantId}::${entityType}`
    const cached = cache.get(cacheKey)
    if (cached !== undefined) return cached
    const rows = await scopedTable(db, tenantId, 'field_definition')
      .select()
      .where('entity_type', '=', entityType)
      .orderBy('sort_order', 'asc')
      .orderBy('key', 'asc')
      .execute()
    const definitions = rows.map((row) => rowToDefinition(row, tenantId))
    cache.set(cacheKey, definitions)
    return definitions
  }

  async function readValues(
    db: Kysely<FieldsDatabase>,
    tenantId: string,
    entityType: string,
    entityId: string,
    definitions: readonly FieldDefinition[],
  ): Promise<Record<string, unknown>> {
    const rows = await scopedTable(db, tenantId, 'field_value')
      .select()
      .where('entity_type', '=', entityType)
      .where('entity_id', '=', entityId)
      .execute()
    const byKey = new Map(definitions.map((d) => [d.key, d]))
    const out: Record<string, unknown> = {}
    for (const row of rows) {
      const definition = byKey.get(row.field_key)
      if (definition !== undefined) out[row.field_key] = denormalise(definition, row)
    }
    return out
  }

  return {
    async defineField(ctx: Ctx, input: DefineFieldInput): Promise<FieldDefinition> {
      assertPermission(ctx, 'fields.define')
      assertFieldableEntityType(input.entityType)
      if (!FIELD_KEY_PATTERN.test(input.key)) {
        throw invalidInput(
          `Field key ${JSON.stringify(input.key)} must match ${FIELD_KEY_PATTERN.source}.`,
          { key: input.key },
        )
      }
      if (!FIELD_TYPES.includes(input.type)) {
        throw invalidInput(`Field type must be one of ${FIELD_TYPES.join(', ')}.`, {
          type: input.type,
        })
      }
      const options = input.options ?? null
      if (input.type === 'enum' && (options === null || options.length === 0)) {
        throw invalidInput('An enum field needs at least one option.', { key: input.key })
      }
      const scale = input.scale ?? 0
      if (!Number.isInteger(scale) || scale < 0) {
        throw invalidInput(`Field scale must be a non-negative integer, received ${scale}.`)
      }

      const { db, tenantId } = await dbOf(ctx)
      const definitions = scopedTable(db, tenantId, 'field_definition')
      const clash = await definitions
        .select()
        .where('entity_type', '=', input.entityType)
        .where('key', '=', input.key)
        .executeTakeFirst()
      if (clash !== undefined) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Field ${input.key} already exists on ${input.entityType}.`,
          fix: 'Pick a different key, or update the existing definition through a migration.',
          details: { entityType: input.entityType, key: input.key },
        })
      }
      const row: FieldDefinitionRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        entity_type: input.entityType,
        key: input.key,
        label: input.label,
        type: input.type,
        required: input.required ?? false,
        options_json: options === null ? null : JSON.stringify(options),
        max_length:
          input.maxLength === null || input.maxLength === undefined
            ? null
            : BigInt(input.maxLength),
        scale: BigInt(scale),
        sort_order: BigInt(input.position ?? 0),
      }
      try {
        await definitions.insert(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ErpError({
            code: knownErrorCodes.CONFLICT,
            message: `Field ${input.key} already exists on ${input.entityType}.`,
            fix: 'Pick a different key, or update the existing definition through a migration.',
            details: { entityType: input.entityType, key: input.key },
          })
        }
        throw error
      }
      cache.delete(`${tenantId}::${input.entityType}`)
      await runtime.audit(ctx, {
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
      return rowToDefinition(row, tenantId)
    },

    async listDefinitions(ctx: Ctx, entityType: string): Promise<readonly FieldDefinition[]> {
      assertPermission(ctx, 'fields.read')
      assertFieldableEntityType(entityType)
      const { db, tenantId } = await dbOf(ctx)
      return loadDefinitions(db, tenantId, entityType)
    },

    async getValues(
      ctx: Ctx,
      entityType: string,
      entityId: string,
    ): Promise<Readonly<Record<string, unknown>>> {
      assertPermission(ctx, 'fields.read')
      assertFieldableEntityType(entityType)
      const { db, tenantId } = await dbOf(ctx)
      const definitions = await loadDefinitions(db, tenantId, entityType)
      return readValues(db, tenantId, entityType, entityId, definitions)
    },

    async setValues(
      ctx: Ctx,
      entityType: string,
      entityId: string,
      values: Readonly<Record<string, unknown>>,
    ): Promise<Readonly<Record<string, unknown>>> {
      assertPermission(ctx, 'fields.write')
      assertFieldableEntityType(entityType)
      const { db, tenantId } = await dbOf(ctx)
      const definitions = await loadDefinitions(db, tenantId, entityType)
      const byKey = new Map(definitions.map((d) => [d.key, d]))

      // Validate everything before writing anything: a bad value must leave
      // neither a partial write nor an audit event behind.
      const normalised = new Map<string, NormalisedFieldValue>()
      for (const [key, value] of Object.entries(values)) {
        const definition = byKey.get(key)
        if (definition === undefined) {
          throw invalidInput(
            `No field ${key} is defined on ${entityType}; refusing to store an undeclared value.`,
            { entityType, key },
          )
        }
        normalised.set(key, normaliseFieldValue(definition, value))
      }

      const before = await readValues(db, tenantId, entityType, entityId, definitions)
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
            `Field ${definition.key} is required on ${entityType} and has no value.`,
            { entityType, key: definition.key, entityId },
          )
        }
      }

      const table = scopedTable(db, tenantId, 'field_value')
      for (const [key, value] of normalised) {
        const definition = byKey.get(key)
        if (definition === undefined) continue
        const existing = await table
          .select()
          .where('entity_type', '=', entityType)
          .where('entity_id', '=', entityId)
          .where('field_key', '=', key)
          .executeTakeFirst()
        const empty =
          value.valueText === null &&
          value.valueNumber === null &&
          value.valueBool === null &&
          value.valueDate === null
        if (empty) {
          if (existing !== undefined) {
            await table
              .deleteFrom()
              .where('entity_type', '=', entityType)
              .where('entity_id', '=', entityId)
              .where('field_key', '=', key)
              .execute()
          }
          continue
        }
        const patch = {
          value_text: toNullableString(value.valueText),
          value_number: value.valueNumber,
          value_bool: value.valueBool,
          value_date: value.valueDate,
        }
        if (existing === undefined) {
          await table.insert({
            entity_type: entityType,
            entity_id: entityId,
            field_key: key,
            ...patch,
          })
        } else {
          await table
            .update()
            .set(patch)
            .where('entity_type', '=', entityType)
            .where('entity_id', '=', entityId)
            .where('field_key', '=', key)
            .execute()
        }
      }

      const changes = diffValues(before, after)
      if (Object.keys(changes).length > 0) {
        await runtime.audit(ctx, {
          action: 'field.values.changed',
          entityType,
          entityId,
          changes,
        })
      }
      return after
    },
  }
}

export function fields(): ModuleManifest<{
  fields: (runtime: ModuleRuntime) => FieldsService
}> {
  return defineModule({
    id: 'fields',
    version: '0.1.0',
    tables: fieldsTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: fieldsTables.flatMap((def) => tableMigrations(def)),
    services: { fields: createFieldsService },
    emits: ['field.defined', 'field.value.changed'],
    listensTo: [],
    permissions: ['fields.read', 'fields.write', 'fields.define'],
  })
}
