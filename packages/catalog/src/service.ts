import {
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  provide,
  token,
} from '@pimacore/core'
import { addColumnMigration, tableMigrations } from '@pimacore/storage'
import { convertQuantity } from './convert'
import {
  catalogCommands,
  catalogQueries,
  createItem,
  defineItemUnit,
  getItem,
  listItems,
  listItemUnits,
  removeItemUnit,
  toBase,
  updateItem,
} from './operations'
import { catalogAddedColumns, catalogTables, itemTable, itemUnitTable } from './schema'
import { CatalogStore } from './store'
import type {
  CreateItemInput,
  DefineItemUnitInput,
  Item,
  ItemKind,
  ItemUnit,
  UpdateItemInput,
} from './types'

/** Products and services. Every method runs a command or query. */
export interface CatalogService {
  create(ctx: Ctx, input: CreateItemInput): Promise<Item>
  update(ctx: Ctx, itemId: string, input: UpdateItemInput): Promise<Item>
  get(ctx: Ctx, itemId: string): Promise<Item>
  list(
    ctx: Ctx,
    filter?: { activeOnly?: boolean; kind?: ItemKind; limit?: number; offset?: number },
  ): Promise<Item[]>
  /**
   * Define another unit an item is counted in. `factor` is how many base
   * units (the item's own `unit`) one of it holds. Defining the same unit and
   * factor again changes nothing.
   */
  defineItemUnit(ctx: Ctx, itemId: string, input: DefineItemUnitInput): Promise<ItemUnit>
  /** Remove a unit. Fails with `UNIT_IN_USE` when any stock move used it. */
  removeItemUnit(ctx: Ctx, itemId: string, unit: string): Promise<{ removed: boolean }>
  /** The item's other units. The base unit is implicit. */
  listItemUnits(ctx: Ctx, itemId: string): Promise<ItemUnit[]>
  /**
   * `quantity` of `unit` as an exact decimal string in the item's base unit.
   * The base unit always works. Fails with `QUANTITY_PRECISION` when the
   * result is not a whole number of millionths, and `UNIT_UNKNOWN` for a unit
   * the item does not have.
   */
  toBase(ctx: Ctx, itemId: string, quantity: string, unit: string): Promise<string>
}

/** What other modules may call: reads their own operation already authorized. */
export interface CatalogInternal {
  get(ctx: Ctx, itemId: string): Promise<Item>
  /**
   * Like `CatalogService.toBase`, for a module that stores the result in the
   * same transaction: the unit row is share-locked, so removing the unit
   * waits for the caller.
   */
  toBase(ctx: Ctx, itemId: string, quantity: string, unit: string): Promise<string>
}

export const catalogApi = token<CatalogInternal>('catalog')

export function createCatalogService(runtime: ModuleRuntime): CatalogService {
  return {
    create: (ctx, input) => runtime.run(createItem, ctx, input),
    update: (ctx, itemId, input) => runtime.run(updateItem, ctx, { itemId, ...input }),
    get: (ctx, itemId) => runtime.run(getItem, ctx, { itemId }),
    list: (ctx, filter = {}) => runtime.run(listItems, ctx, filter),
    defineItemUnit: (ctx, itemId, input) => runtime.run(defineItemUnit, ctx, { itemId, ...input }),
    removeItemUnit: (ctx, itemId, unit) => runtime.run(removeItemUnit, ctx, { itemId, unit }),
    listItemUnits: (ctx, itemId) => runtime.run(listItemUnits, ctx, { itemId }),
    toBase: (ctx, itemId, quantity, unit) => runtime.run(toBase, ctx, { itemId, quantity, unit }),
  }
}

export function catalog(): ModuleManifest<{
  catalog: (runtime: ModuleRuntime) => CatalogService
}> {
  return defineModule({
    id: 'catalog',
    version: '0.1.0',
    tables: catalogTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    // Steps are only ever appended: the unit table comes after the released item steps.
    migrations: [
      ...tableMigrations(itemTable),
      ...catalogAddedColumns.map(({ table, column }) => addColumnMigration(table, column)),
      ...tableMigrations(itemUnitTable),
    ],
    services: { catalog: createCatalogService },
    provides: [
      provide(catalogApi, (runtime) => ({
        get: (ctx, itemId) => runtime.runInternal(getItem, ctx, { itemId }),
        toBase: async (ctx, itemId, quantity, unit) =>
          convertQuantity(await CatalogStore.open(runtime, ctx), itemId, quantity, unit, true),
      })),
    ],
    commands: catalogCommands,
    queries: catalogQueries,
    emits: ['item.created', 'item.updated', 'item.unit.defined', 'item.unit.removed'],
    listensTo: [],
    permissions: ['catalog.read', 'catalog.write'],
  })
}
