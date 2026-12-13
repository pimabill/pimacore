import {
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  Money,
  newId,
} from '@pimacore/core'
import {
  engineForKind,
  isUniqueViolation,
  type Kysely,
  kyselyFor,
  scopedTable,
  tableMigrations,
  toBigIntValue,
  toBoolValue,
  toNullableString,
} from '@pimacore/storage'
import { catalogTables } from './schema'

/** A sellable thing. Catalog only: no stock, no valuation, no inventory pack. */
export interface Item {
  readonly id: string
  readonly tenantId: string
  readonly code: string
  readonly name: string
  readonly unit: string
  readonly unitPrice: Money
  readonly taxCode: string | null
  readonly active: boolean
}

export interface CatalogService {
  create(ctx: Ctx, input: Omit<Item, 'id' | 'tenantId'>): Promise<Item>
  get(ctx: Ctx, itemId: string): Promise<Item>
  list(ctx: Ctx): Promise<Item[]>
}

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
}

export interface CatalogDatabase {
  item: ItemRow
}

function rowToItem(row: ItemRow): Item {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    name: row.name,
    unit: row.unit,
    unitPrice: Money.of(toBigIntValue(row.unit_price_minor), row.unit_price_currency),
    taxCode: toNullableString(row.tax_code),
    active: toBoolValue(row.active),
  }
}

export function createCatalogService(runtime: ModuleRuntime): CatalogService {
  const engine = engineForKind(runtime.dialect)

  const dbOf = async (ctx: Ctx): Promise<{ db: Kysely<CatalogDatabase>; tenantId: string }> => {
    const scoped = await runtime.resolveDb(ctx)
    return { db: kyselyFor<CatalogDatabase>(scoped, engine), tenantId: scoped.tenantId }
  }

  async function loadItem(
    db: Kysely<CatalogDatabase>,
    tenantId: string,
    itemId: string,
  ): Promise<ItemRow> {
    const row = await scopedTable(db, tenantId, 'item')
      .select()
      .where('id', '=', itemId)
      .executeTakeFirst()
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

  return {
    async create(ctx: Ctx, input: Omit<Item, 'id' | 'tenantId'>): Promise<Item> {
      assertPermission(ctx, 'catalog.write')
      if (
        input.code.trim().length === 0 ||
        input.name.trim().length === 0 ||
        input.unit.trim().length === 0
      ) {
        throw invalidInput('An item needs a non-empty code, name and unit.')
      }
      if (input.unitPrice.isNegative()) {
        throw invalidInput('An item unit price cannot be negative.')
      }
      const { db, tenantId } = await dbOf(ctx)
      const row: ItemRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        code: input.code.trim(),
        name: input.name.trim(),
        unit: input.unit.trim(),
        unit_price_minor: input.unitPrice.amount,
        unit_price_currency: input.unitPrice.currency,
        tax_code: input.taxCode?.trim() ? input.taxCode.trim() : null,
        active: input.active,
        created_at: runtime.clock.now().toISOString(),
      }
      try {
        await scopedTable(db, tenantId, 'item').insert(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ErpError({
            code: knownErrorCodes.CONFLICT,
            message: `Item code ${row.code} already exists for this tenant.`,
            fix: 'Pick a different code, or use the existing item.',
            details: { code: row.code },
          })
        }
        throw error
      }
      await runtime.audit(ctx, {
        action: 'item.created',
        entityType: 'item',
        entityId: row.id,
        changes: {
          code: { from: null, to: row.code },
          name: { from: null, to: row.name },
          unit: { from: null, to: row.unit },
          unit_price_minor: { from: null, to: row.unit_price_minor.toString() },
          unit_price_currency: { from: null, to: row.unit_price_currency },
          tax_code: { from: null, to: row.tax_code },
          active: { from: null, to: row.active },
        },
      })
      await runtime.outbox(ctx, {
        type: 'item.created',
        payload: { itemId: row.id, code: row.code, name: row.name },
        aggregateType: 'item',
        aggregateId: row.id,
      })
      return rowToItem(row)
    },

    async get(ctx: Ctx, itemId: string): Promise<Item> {
      assertPermission(ctx, 'catalog.read')
      const { db, tenantId } = await dbOf(ctx)
      return rowToItem(await loadItem(db, tenantId, itemId))
    },

    async list(ctx: Ctx): Promise<Item[]> {
      assertPermission(ctx, 'catalog.read')
      const { db, tenantId } = await dbOf(ctx)
      const rows = await scopedTable(db, tenantId, 'item').select().orderBy('code', 'asc').execute()
      return rows.map(rowToItem)
    },
  }
}

export function catalog(): ModuleManifest<{
  catalog: (runtime: ModuleRuntime) => CatalogService
}> {
  return defineModule({
    id: 'catalog',
    version: '0.1.0',
    dependsOn: ['parties'],
    tables: catalogTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: catalogTables.flatMap((def) => tableMigrations(def)),
    services: { catalog: createCatalogService },
    emits: ['item.created', 'item.updated'],
    listensTo: [],
    permissions: ['catalog.read', 'catalog.write'],
  })
}
