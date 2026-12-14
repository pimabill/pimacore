import {
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  provide,
  token,
} from '@pimacore/core'
import { addColumnMigration, tableMigrations } from '@pimacore/storage'
import {
  catalogCommands,
  catalogQueries,
  createItem,
  getItem,
  listItems,
  updateItem,
} from './operations'
import { catalogAddedColumns, catalogTables } from './schema'
import type { CreateItemInput, Item, ItemKind, UpdateItemInput } from './types'

/** Products and services. Every method runs a command or query. */
export interface CatalogService {
  create(ctx: Ctx, input: CreateItemInput): Promise<Item>
  update(ctx: Ctx, itemId: string, input: UpdateItemInput): Promise<Item>
  get(ctx: Ctx, itemId: string): Promise<Item>
  list(
    ctx: Ctx,
    filter?: { activeOnly?: boolean; kind?: ItemKind; limit?: number; offset?: number },
  ): Promise<Item[]>
}

/** What other modules may call: reads their own operation already authorized. */
export interface CatalogInternal {
  get(ctx: Ctx, itemId: string): Promise<Item>
}

export const catalogApi = token<CatalogInternal>('catalog')

export function createCatalogService(runtime: ModuleRuntime): CatalogService {
  return {
    create: (ctx, input) => runtime.run(createItem, ctx, input),
    update: (ctx, itemId, input) => runtime.run(updateItem, ctx, { itemId, ...input }),
    get: (ctx, itemId) => runtime.run(getItem, ctx, { itemId }),
    list: (ctx, filter = {}) => runtime.run(listItems, ctx, filter),
  }
}

export function catalog(): ModuleManifest<{
  catalog: (runtime: ModuleRuntime) => CatalogService
}> {
  return defineModule({
    id: 'catalog',
    version: '0.1.0',
    tables: catalogTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: [
      ...catalogTables.flatMap((def) => tableMigrations(def)),
      ...catalogAddedColumns.map(({ table, column }) => addColumnMigration(table, column)),
    ],
    services: { catalog: createCatalogService },
    provides: [
      provide(catalogApi, (runtime) => ({
        get: (ctx, itemId) => runtime.runInternal(getItem, ctx, { itemId }),
      })),
    ],
    commands: catalogCommands,
    queries: catalogQueries,
    emits: ['item.created', 'item.updated'],
    listensTo: [],
    permissions: ['catalog.read', 'catalog.write'],
  })
}
