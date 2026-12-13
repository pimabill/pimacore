import { col, type TableDef, table } from '@pimacore/storage'

export const tenantSettingsTable: TableDef = table('tenant_settings', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('key').notNull())
  t.column(col.longtext('value_json').notNull())
  t.column(col.timestamp('updated_at').notNull())
  t.column(col.text('updated_by').notNull())
  t.primaryKey('tenant_id', 'key')
})

export const settingsTables: readonly TableDef[] = [tenantSettingsTable]
