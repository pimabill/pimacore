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

/**
 * Another unit an item can be counted and sold in, with how many base units
 * (the item's own `unit`) one of it holds. The base unit is implicit.
 */
export const itemUnitTable: TableDef = table('item_unit', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('unit').notNull())
  // An exact decimal string: 50, 0.001.
  t.column(col.text('factor').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'item_id', 'unit')
  t.foreignKey(['tenant_id', 'item_id'], 'item', ['tenant_id', 'id'])
})

export const catalogTables: readonly TableDef[] = [itemTable, itemUnitTable]

/**
 * Columns added to tables after their first release, each its own migration
 * step. The table definitions above stay as they were released.
 */
export const catalogAddedColumns: readonly { table: string; column: ColumnDef }[] = [
  // Goods or service; items from before kinds existed are goods.
  { table: 'item', column: col.text('kind').notNull().default('goods').build() },
]
