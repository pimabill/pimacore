import { col, sql, type TableDef, table } from '@pimacore/storage'

export const tenantSettingsTable: TableDef = table('tenant_settings', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('key').notNull())
  t.column(col.longtext('value_json').notNull())
  t.column(col.timestamp('updated_at').notNull())
  t.column(col.text('updated_by').notNull())
  t.primaryKey('tenant_id', 'key')
})

export const settingsSequenceTable: TableDef = table('settings_sequence', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('series').notNull())
  t.column(col.bigint('next_value').notNull().default(0))
  t.primaryKey('tenant_id', 'series')
  t.check(sql`${sql.id('next_value')} >= 0`)
})

export const settingsTables: readonly TableDef[] = [tenantSettingsTable, settingsSequenceTable]
