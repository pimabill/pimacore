import { type ColumnDef, col, sql, type TableDef, table } from '@pimacore/storage'

/** A place stock is kept: a warehouse, a shop, a van. */
export const inventoryLocationTable: TableDef = table('inventory_location', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('code').notNull())
  t.column(col.text('name').notNull())
  t.column(col.bool('active').notNull().default(true))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_inventory_location_code', ['tenant_id', 'code'])
})

/**
 * A catalog item whose stock is tracked, with its totals across locations.
 * Cost is the moving average `value_minor / quantity_micro`, item-wide.
 * Every movement locks this row first, so it also serialises the item.
 */
export const inventoryItemTable: TableDef = table('inventory_item', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('currency').notNull())
  t.column(col.bigint('quantity_micro').notNull().default(0))
  t.column(col.bigint('value_minor').notNull().default(0))
  t.column(col.timestamp('created_at').notNull())
  t.column(col.timestamp('updated_at').notNull())
  t.primaryKey('tenant_id', 'item_id')
  t.foreignKey(['tenant_id', 'item_id'], 'item', ['tenant_id', 'id'])
  t.check(sql`${sql.id('quantity_micro')} >= 0`)
  t.check(sql`${sql.id('value_minor')} >= 0`)
})

/** Quantity of one item at one location. */
export const inventoryBalanceTable: TableDef = table('inventory_balance', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('location_id').notNull())
  t.column(col.bigint('quantity_micro').notNull().default(0))
  t.primaryKey('tenant_id', 'item_id', 'location_id')
  t.index('ix_inventory_balance_location', ['tenant_id', 'location_id'])
  t.foreignKey(['tenant_id', 'item_id'], 'inventory_item', ['tenant_id', 'item_id'])
  t.foreignKey(['tenant_id', 'location_id'], 'inventory_location', ['tenant_id', 'id'])
  t.check(sql`${sql.id('quantity_micro')} >= 0`)
})

/** One receipt, issue, transfer, count or reversal, with its journal. */
export const inventoryMoveTable: TableDef = table('inventory_move', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('kind').notNull())
  t.column(col.text('location_id').notNull())
  t.column(col.text('to_location_id'))
  t.column(col.text('occurred_on').notNull())
  t.column(col.text('currency').notNull())
  t.column(col.text('journal_id'))
  // The account on the other side of the inventory account in this move's journal.
  t.column(col.text('counter_account_id'))
  t.column(col.text('reference'))
  t.column(col.text('source_type'))
  t.column(col.text('source_id'))
  t.column(col.text('reverses_move_id'))
  t.column(col.text('idempotency_key').notNull())
  t.column(col.text('request_hash').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_inventory_move_idempotency', ['tenant_id', 'idempotency_key'])
  t.index('ix_inventory_move_source', ['tenant_id', 'source_type', 'source_id'])
  t.index('ix_inventory_move_date', ['tenant_id', 'occurred_on'])
  t.check(sql`${sql.id('kind')} in ('receipt', 'issue', 'transfer', 'count', 'reversal')`)
})

/** A move's effect on one item at one location: signed quantity and value. */
export const inventoryMoveLineTable: TableDef = table('inventory_move_line', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('move_id').notNull())
  t.column(col.bigint('position').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('location_id').notNull())
  t.column(col.bigint('quantity_micro').notNull())
  t.column(col.bigint('value_minor').notNull())
  t.primaryKey('tenant_id', 'id')
  t.index('ix_inventory_move_line_move', ['tenant_id', 'move_id'])
  t.index('ix_inventory_move_line_item', ['tenant_id', 'item_id'])
  t.foreignKey(['tenant_id', 'move_id'], 'inventory_move', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'item_id'], 'inventory_item', ['tenant_id', 'item_id'])
})

export const inventoryTables: readonly TableDef[] = [
  inventoryLocationTable,
  inventoryItemTable,
  inventoryBalanceTable,
  inventoryMoveTable,
  inventoryMoveLineTable,
]

/**
 * Columns added to tables after their first release, each its own migration
 * step. The table definitions above stay as they were released.
 */
export const inventoryAddedColumns: readonly { table: string; column: ColumnDef }[] = [
  // What the user typed on a line given in one of the item's units; null when the line was in the base unit.
  { table: 'inventory_move_line', column: col.text('entered_unit').build() },
  { table: 'inventory_move_line', column: col.text('entered_quantity').build() },
]
