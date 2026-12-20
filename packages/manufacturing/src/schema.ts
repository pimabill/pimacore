import { col, sql, type TableDef, table } from '@pimacore/storage'

/** Serialises changes to a tenant's bills of materials, so cycle checks and "one active version" cannot race. */
export const mfgBomLockTable: TableDef = table('mfg_bom_lock', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.primaryKey('tenant_id')
})

/** One version of the recipe for an item. Versions are never edited; add a new one. */
export const mfgBomTable: TableDef = table('mfg_bom', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.bigint('version').notNull())
  // How much of the item this recipe makes, in the item's base unit, as an exact decimal.
  t.column(col.text('output_quantity').notNull())
  t.column(col.bool('active').notNull().default(false))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_mfg_bom_version', ['tenant_id', 'item_id', 'version'])
  t.index('ix_mfg_bom_item_active', ['tenant_id', 'item_id', 'active'])
  t.foreignKey(['tenant_id', 'item_id'], 'item', ['tenant_id', 'id'])
  t.check(sql`${sql.id('version')} >= 1`)
})

/** A component of a recipe: how much of it, as entered and in the base unit, and the scrap allowed. */
export const mfgBomLineTable: TableDef = table('mfg_bom_line', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('bom_id').notNull())
  t.column(col.bigint('position').notNull())
  t.column(col.text('component_item_id').notNull())
  // What the user typed, in `unit` (null: the component's base unit).
  t.column(col.text('quantity').notNull())
  t.column(col.text('unit'))
  // The same quantity in the component's base unit, fixed when the version is created.
  t.column(col.text('base_quantity').notNull())
  // Extra percent of the component to allow for waste, as an exact decimal.
  t.column(col.text('scrap_percent').notNull())
  t.primaryKey('tenant_id', 'id')
  t.index('ix_mfg_bom_line_bom', ['tenant_id', 'bom_id'])
  t.foreignKey(['tenant_id', 'bom_id'], 'mfg_bom', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'component_item_id'], 'item', ['tenant_id', 'id'])
})

/**
 * One run of a recipe at a location: planned, then completed (components out,
 * finished goods in) or reversed. The recipe version is fixed when the order is planned.
 */
export const mfgProductionOrderTable: TableDef = table('mfg_production_order', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('number').notNull())
  t.column(col.text('bom_id').notNull())
  t.column(col.text('item_id').notNull())
  t.column(col.text('location_id').notNull())
  // Exact decimals, in the item's base unit.
  t.column(col.text('planned_quantity').notNull())
  t.column(col.text('status').notNull())
  t.column(col.text('produced_quantity').notNull().default('0'))
  t.column(col.text('waste_quantity').notNull().default('0'))
  t.column(col.bigint('overhead_minor').notNull().default(0))
  t.column(col.text('currency'))
  t.column(col.text('lot_code'))
  t.column(col.text('completed_on'))
  t.column(col.text('issue_move_id'))
  t.column(col.text('receipt_move_id'))
  t.column(col.text('overhead_journal_id'))
  t.column(col.text('waste_journal_id'))
  // Planning is idempotent on `idempotency_key`; completing and reversing on their own keys.
  t.column(col.text('idempotency_key').notNull())
  t.column(col.text('completion_key'))
  t.column(col.text('reversal_key'))
  t.column(col.timestamp('created_at').notNull())
  t.column(col.timestamp('updated_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_mfg_production_order_number', ['tenant_id', 'number'])
  t.unique('uq_mfg_production_order_key', ['tenant_id', 'idempotency_key'])
  t.index('ix_mfg_production_order_status', ['tenant_id', 'status'])
  t.foreignKey(['tenant_id', 'bom_id'], 'mfg_bom', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'item_id'], 'item', ['tenant_id', 'id'])
  t.check(sql`${sql.id('status')} in ('planned', 'completed', 'reversed')`)
})

export const manufacturingTables: readonly TableDef[] = [
  mfgBomLockTable,
  mfgBomTable,
  mfgBomLineTable,
  mfgProductionOrderTable,
]
