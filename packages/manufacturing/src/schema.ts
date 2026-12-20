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

export const manufacturingTables: readonly TableDef[] = [
  mfgBomLockTable,
  mfgBomTable,
  mfgBomLineTable,
]
