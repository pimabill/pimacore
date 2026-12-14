import { type Ctx, ErpError, knownErrorCodes, type ModuleRuntime, Money } from '@pimacore/core'
import {
  engineForKind,
  type Kysely,
  kyselyFor,
  scopedTable,
  toBigIntValue,
  toBoolValue,
  toNullableString,
} from '@pimacore/storage'
import type { Item } from './types'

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

export interface CatalogDatabase {
  item: ItemRow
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
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<CatalogStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new CatalogStore(
      kyselyFor<CatalogDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
    )
  }

  table() {
    return scopedTable(this.db, this.tenantId, 'item')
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
