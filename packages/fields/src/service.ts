import { type Ctx, defineModule, type ModuleManifest, type ModuleRuntime } from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import {
  defineField,
  fieldsCommands,
  fieldsQueries,
  getFieldValues,
  listFieldDefinitions,
  setFieldValues,
} from './operations'
import { fieldsTables } from './schema'
import type { FieldDefinition, FieldType } from './types'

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

/** Custom fields on business records. Every method runs a command or query. */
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

export function createFieldsService(runtime: ModuleRuntime): FieldsService {
  return {
    defineField: (ctx, input) => runtime.run(defineField, ctx, input),
    listDefinitions: (ctx, entityType) => runtime.run(listFieldDefinitions, ctx, { entityType }),
    getValues: (ctx, entityType, entityId) =>
      runtime.run(getFieldValues, ctx, { entityType, entityId }),
    setValues: (ctx, entityType, entityId, values) =>
      runtime.run(setFieldValues, ctx, {
        entityType,
        entityId,
        values: values as Readonly<Record<string, string | number | bigint | boolean | null>>,
      }),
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
    commands: fieldsCommands,
    queries: fieldsQueries,
    emits: ['field.defined', 'field.values.changed'],
    listensTo: [],
    permissions: ['fields.read', 'fields.write', 'fields.define'],
  })
}
