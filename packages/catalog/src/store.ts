import {
  type Ctx,
  ErpError,
  knownErrorCodes,
  type ModuleRuntime,
  Money,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  shareLock,
  toBigIntValue,
  toBoolValue,
  toNullableString,
} from '@pimacore/storage'
import type { Item, ItemUnit } from './types'

/** Typed access to the item table for one tenant. Not part of the public API. */

export interface ItemRow {
  tenant_id: string
  id: string
  code: string
  name: string
  unit: string
  unit_price_minor: bigint
  unit_price_currency: string
  tax_code: string | null
  active: boolean
  created_at: string
  kind: string
}

export interface ItemUnitRow {
  tenant_id: string
  item_id: string
  unit: string
  factor: string
  created_at: string
}

export interface CatalogDatabase {
  item: ItemRow
  item_unit: ItemUnitRow
}

export function rowToItemUnit(row: ItemUnitRow): ItemUnit {
  return { itemId: row.item_id, unit: row.unit, factor: row.factor }
}

export function rowToItem(row: ItemRow): Item {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    name: row.name,
    unit: row.unit,
    unitPrice: Money.of(toBigIntValue(row.unit_price_minor), row.unit_price_currency),
    taxCode: toNullableString(row.tax_code),
    active: toBoolValue(row.active),
    kind: row.kind === 'service' ? 'service' : 'goods',
  }
}

export class CatalogStore {
  constructor(
    readonly db: Kysely<CatalogDatabase>,
    readonly tenantId: string,
    readonly executor: SqlExecutor,
    readonly runtime: ModuleRuntime,
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<CatalogStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new CatalogStore(
      kyselyFor<CatalogDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
      scoped.executor,
      runtime,
    )
  }

  table() {
    return scopedTable(this.db, this.tenantId, 'item')
  }

  unitTable() {
    return scopedTable(this.db, this.tenantId, 'item_unit')
  }

  /** One alternate unit of an item. `lock` takes a shared row lock, so a concurrent removal waits for the caller's transaction. */
  async itemUnit(itemId: string, unit: string, lock = false): Promise<ItemUnitRow | undefined> {
    const query = this.unitTable().select().where('item_id', '=', itemId).where('unit', '=', unit)
    return (lock ? shareLock(query, engineForKind(this.runtime.dialect)) : query).executeTakeFirst()
  }

  /** An exclusive lock on the unit row, so removing or changing it waits for in-flight moves. */
  async lockItemUnit(itemId: string, unit: string): Promise<ItemUnitRow | undefined> {
    const query = this.unitTable().select().where('item_id', '=', itemId).where('unit', '=', unit)
    return exclusiveLock(query, engineForKind(this.runtime.dialect)).executeTakeFirst()
  }

  async itemUnits(itemId: string): Promise<ItemUnitRow[]> {
    return this.unitTable().select().where('item_id', '=', itemId).orderBy('unit', 'asc').execute()
  }

  /** False when the unit is already defined for the item. */
  async insertItemUnit(row: ItemUnitRow): Promise<boolean> {
    return insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.unitTable().insert(row)
    })
  }

  async item(itemId: string): Promise<ItemRow> {
    const row = await this.table().select().where('id', '=', itemId).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Item ${itemId} does not exist for this tenant.`,
        fix: 'Create the item first, or correct the item id.',
        details: { itemId },
      })
    }
    return row
  }

  async list(filter: {
    activeOnly: boolean
    kind?: string
    limit: number
    offset: number
  }): Promise<ItemRow[]> {
    let query = this.table().select()
    if (filter.activeOnly) query = query.where('active', '=', true)
    if (filter.kind !== undefined) query = query.where('kind', '=', filter.kind)
    return query.orderBy('code', 'asc').limit(filter.limit).offset(filter.offset).execute()
  }
}
