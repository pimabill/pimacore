import { type ColumnDef, col, sql, type TableDef, table } from '@pimacore/storage'

export const itemTable: TableDef = table('item', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('code').notNull())
  t.column(col.text('name').notNull())
  t.column(col.text('unit').notNull())
  t.column(col.bigint('unit_price_minor').notNull())
  t.column(col.text('unit_price_currency').notNull())
  t.column(col.text('tax_code'))
  t.column(col.bool('active').notNull().default(true))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_item_code', ['tenant_id', 'code'])
  t.check(sql`${sql.id('unit_price_minor')} >= 0`)
})

export const catalogTables: readonly TableDef[] = [itemTable]

/**
 * Columns added to tables after their first release, each its own migration
 * step. The table definitions above stay as they were released.
 */
export const catalogAddedColumns: readonly { table: string; column: ColumnDef }[] = [
  // Goods or service; items from before kinds existed are goods.
  { table: 'item', column: col.text('kind').notNull().default('goods').build() },
]
