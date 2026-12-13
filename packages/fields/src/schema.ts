import { col, sql, type TableDef, table } from '@pimacore/storage'

export const fieldDefinitionTable: TableDef = table('field_definition', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('entity_type').notNull())
  t.column(col.text('key').notNull())
  t.column(col.text('label').notNull())
  t.column(col.text('type').notNull())
  t.column(col.bool('required').notNull().default(false))
  t.column(col.longtext('options_json'))
  t.column(col.bigint('max_length'))
  t.column(col.bigint('scale').notNull().default(0))
  t.column(col.bigint('sort_order').notNull().default(0))
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_field_definition_key', ['tenant_id', 'entity_type', 'key'])
  t.index('ix_field_definition_entity', ['tenant_id', 'entity_type', 'sort_order'])
  t.check(
    sql`${sql.id('type')} in ('text', 'longtext', 'number', 'boolean', 'date', 'enum', 'party')`,
  )
  t.check(sql`${sql.id('scale')} >= 0`)
})

export const fieldValueTable: TableDef = table('field_value', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('entity_type').notNull())
  t.column(col.text('entity_id').notNull())
  t.column(col.text('field_key').notNull())
  t.column(col.text('value_text'))
  t.column(col.bigint('value_number'))
  t.column(col.bool('value_bool'))
  t.column(col.text('value_date'))
  t.primaryKey('tenant_id', 'entity_type', 'entity_id', 'field_key')
  t.index('ix_field_value_keys', ['tenant_id', 'entity_type', 'field_key'])
  t.index('ix_field_value_filter', ['tenant_id', 'entity_type', 'value_text'], {
    prefix: { value_text: 32 },
  })
})

export const fieldsTables: readonly TableDef[] = [fieldDefinitionTable, fieldValueTable]
