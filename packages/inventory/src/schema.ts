import { type ColumnDef, col, sql, type TableDef, table } from '@pimacore/storage'

/** Coordinates the first stock move with costing changes, including for an empty tenant. */
export const inventoryCostingLockTable: TableDef = table('inventory_costing_lock', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('method'))
  t.primaryKey('tenant_id')
})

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

/** A batch of one item, identified by the code printed on it. Receiving into an existing code adds to the lot. */
export const inventoryLotTable: TableDef = table('inventory_lot', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('code').notNull())
  // The last day the lot may be sold or used; null for items that do not expire.
  t.column(col.text('expires_on'))
  t.column(col.text('received_on').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_inventory_lot_code', ['tenant_id', 'item_id', 'code'])
  t.index('ix_inventory_lot_expiry', ['tenant_id', 'expires_on'])
  t.foreignKey(['tenant_id', 'item_id'], 'inventory_item', ['tenant_id', 'item_id'])
})

/**
 * Quantity of one lot at one location, with its share of the item's value.
 * Lot balances are a breakdown of the item and location balances and always sum to them.
 */
export const inventoryLotBalanceTable: TableDef = table('inventory_lot_balance', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('location_id').notNull())
  t.column(col.text('lot_id').notNull())
  t.column(col.bigint('quantity_micro').notNull().default(0))
  t.column(col.bigint('value_minor').notNull().default(0))
  t.primaryKey('tenant_id', 'item_id', 'location_id', 'lot_id')
  t.index('ix_inventory_lot_balance_lot', ['tenant_id', 'lot_id'])
  t.foreignKey(['tenant_id', 'item_id'], 'inventory_item', ['tenant_id', 'item_id'])
  t.foreignKey(['tenant_id', 'location_id'], 'inventory_location', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'lot_id'], 'inventory_lot', ['tenant_id', 'id'])
  t.check(sql`${sql.id('quantity_micro')} >= 0`)
})

/** Tables added after the first release; their migration steps follow the columns below. */
export const inventoryLotTables: readonly TableDef[] = [inventoryLotTable, inventoryLotBalanceTable]

/**
 * Columns added to tables after their first release, each its own migration
 * step. The table definitions above stay as they were released.
 */
export const inventoryAddedColumns: readonly { table: string; column: ColumnDef }[] = [
  // What the user typed on a line given in one of the item's units; null when the line was in the base unit.
  { table: 'inventory_move_line', column: col.text('entered_unit').build() },
  { table: 'inventory_move_line', column: col.text('entered_quantity').build() },
  // How the item is tracked: 'none', 'lot' or 'lot_expiry'.
  { table: 'inventory_item', column: col.text('tracking').notNull().default('none').build() },
  // The lot a move line took stock from or put it into; null for items without lots.
  { table: 'inventory_move_line', column: col.text('lot_id').build() },
]

/** Columns added to the lot tables after their first release, each its own migration step. */
export const inventoryLotAddedColumns: readonly { table: string; column: ColumnDef }[] = [
  // A hidden cost layer: the lot an untracked item's receipt creates under FIFO. Never listed as a lot.
  { table: 'inventory_lot', column: col.bool('system').notNull().default(false).build() },
  // What a move line took from its lot, when that is not the line's own value: under moving average
  // the lot gives up what it holds, while the line keeps the item's average share the journal posts.
  { table: 'inventory_move_line', column: col.bigint('lot_value_minor').build() },
]

/**
 * Stock sold past what the books held. Lots, layers and balances never go
 * negative, so the shortage is its own record: it is valued when it is made,
 * and settled by the next receipt of the item at the location.
 */
export const inventoryShortfallTable: TableDef = table('inventory_stock_shortfall', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('location_id').notNull())
  // What is still open.
  t.column(col.bigint('quantity_micro').notNull())
  t.column(col.bigint('original_quantity_micro').notNull())
  // The estimate for the original quantity, and the part of it still open.
  t.column(col.bigint('estimated_value_minor').notNull())
  t.column(col.bigint('open_value_minor').notNull())
  // What the receipts that settled it were worth.
  t.column(col.bigint('settled_value_minor').notNull().default(0))
  // True when the item had no known cost when the shortfall was made.
  t.column(col.bool('unvalued').notNull().default(false))
  t.column(col.text('status').notNull())
  t.column(col.text('reason').notNull())
  t.column(col.text('move_id').notNull())
  t.column(col.text('source_type'))
  t.column(col.text('source_id'))
  t.column(col.timestamp('created_at').notNull())
  t.column(col.timestamp('settled_at'))
  t.column(col.text('write_off_reason'))
  t.column(col.text('write_off_journal_id'))
  t.primaryKey('tenant_id', 'id')
  t.index('ix_inventory_shortfall_open', ['tenant_id', 'item_id', 'location_id', 'status'])
  t.index('ix_inventory_shortfall_move', ['tenant_id', 'move_id'])
  t.foreignKey(['tenant_id', 'item_id'], 'inventory_item', ['tenant_id', 'item_id'])
  t.foreignKey(['tenant_id', 'location_id'], 'inventory_location', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'move_id'], 'inventory_move', ['tenant_id', 'id'])
  t.check(sql`${sql.id('quantity_micro')} >= 0`)
  t.check(sql`${sql.id('open_value_minor')} >= 0`)
  t.check(sql`${sql.id('status')} in ('open', 'settled', 'written_off', 'reversed')`)
  t.check(sql`${sql.id('reason')} in ('none_left', 'expired_only')`)
})

/** One receipt's settling of one shortfall: how much, at what value, into which lot. */
export const inventoryShortfallSettlementTable: TableDef = table(
  'inventory_shortfall_settlement',
  (t) => {
    t.column(col.text('tenant_id').notNull())
    t.column(col.text('id').notNull())
    t.column(col.text('shortfall_id').notNull())
    t.column(col.text('move_id').notNull())
    t.column(col.bigint('quantity_micro').notNull())
    // The part of the shortfall's estimate this settling cleared.
    t.column(col.bigint('estimate_minor').notNull())
    // What the received units were worth.
    t.column(col.bigint('received_value_minor').notNull())
    t.column(col.text('lot_id'))
    t.column(col.timestamp('created_at').notNull())
    t.primaryKey('tenant_id', 'id')
    t.index('ix_inventory_shortfall_settlement_shortfall', ['tenant_id', 'shortfall_id'])
    t.index('ix_inventory_shortfall_settlement_move', ['tenant_id', 'move_id'])
    t.foreignKey(['tenant_id', 'shortfall_id'], 'inventory_stock_shortfall', ['tenant_id', 'id'])
    t.foreignKey(['tenant_id', 'move_id'], 'inventory_move', ['tenant_id', 'id'])
    t.check(sql`${sql.id('quantity_micro')} > 0`)
  },
)

/** Tables added with selling past stock; their migration steps follow the earlier ones. */
export const inventoryShortfallTables: readonly TableDef[] = [
  inventoryShortfallTable,
  inventoryShortfallSettlementTable,
]

/** Columns added to the item table with selling past stock, each its own migration step. */
export const inventoryShortfallAddedColumns: readonly { table: string; column: ColumnDef }[] = [
  // What a unit cost when it last came in, per whole base unit, to value a shortfall of an item that is out of stock.
  { table: 'inventory_item', column: col.bigint('last_unit_cost_minor').build() },
]
