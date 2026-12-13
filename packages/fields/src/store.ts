import type { Ctx, ModuleRuntime } from '@pimacore/core'
import {
  engineForKind,
  type Kysely,
  kyselyFor,
  scopedTable,
  toBigIntValue,
  toBoolValue,
  toNullableBigInt,
  toNullableBool,
  toNullableString,
} from '@pimacore/storage'
import type { FieldDefinition, FieldType, NormalisedFieldValue } from './types'

/** Typed access to the custom-field tables for one tenant. Not part of the public API. */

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

export function rowToDefinition(row: FieldDefinitionRow): FieldDefinition {
  const maxLength = toNullableBigInt(row.max_length)
  return {
    id: row.id,
    tenantId: row.tenant_id,
    entityType: row.entity_type,
    key: row.key,
    label: row.label,
    type: row.type as FieldType,
    required: toBoolValue(row.required),
    options: row.options_json === null ? null : (JSON.parse(row.options_json) as string[]),
    maxLength: maxLength === null ? null : Number(maxLength),
    scale: Number(toBigIntValue(row.scale)),
    position: Number(toBigIntValue(row.sort_order)),
  }
}

export function rowToValue(row: FieldValueRow): NormalisedFieldValue {
  return {
    valueText: toNullableString(row.value_text),
    valueNumber: toNullableBigInt(row.value_number),
    valueBool: toNullableBool(row.value_bool),
    valueDate: toNullableString(row.value_date),
  }
}

export class FieldsStore {
  constructor(
    readonly db: Kysely<FieldsDatabase>,
    readonly tenantId: string,
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<FieldsStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new FieldsStore(
      kyselyFor<FieldsDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
    )
  }

  table<T extends keyof FieldsDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  async definitions(entityType: string): Promise<FieldDefinition[]> {
    const rows = await this.table('field_definition')
      .select()
      .where('entity_type', '=', entityType)
      .orderBy('sort_order', 'asc')
      .orderBy('key', 'asc')
      .execute()
    return rows.map(rowToDefinition)
  }

  async definition(entityType: string, key: string): Promise<FieldDefinitionRow | undefined> {
    return this.table('field_definition')
      .select()
      .where('entity_type', '=', entityType)
      .where('key', '=', key)
      .executeTakeFirst()
  }

  async values(entityType: string, entityId: string): Promise<FieldValueRow[]> {
    return this.table('field_value')
      .select()
      .where('entity_type', '=', entityType)
      .where('entity_id', '=', entityId)
      .execute()
  }

  /** Store a value, replacing any existing one; an empty value deletes the row. */
  async putValue(
    entityType: string,
    entityId: string,
    key: string,
    value: NormalisedFieldValue,
    empty: boolean,
  ): Promise<void> {
    const table = this.table('field_value')
    await table
      .deleteFrom()
      .where('entity_type', '=', entityType)
      .where('entity_id', '=', entityId)
      .where('field_key', '=', key)
      .execute()
    if (empty) return
    await table.insert({
      entity_type: entityType,
      entity_id: entityId,
      field_key: key,
      value_text: value.valueText,
      value_number: value.valueNumber,
      value_bool: value.valueBool,
      value_date: value.valueDate,
    })
  }
}
