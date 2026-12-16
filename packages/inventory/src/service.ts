import { type Ctx, defineModule, type ModuleManifest, type ModuleRuntime } from '@pimacore/core'
import { documentsApi } from '@pimacore/documents'
import { addColumnMigration, tableMigrations } from '@pimacore/storage'
import {
  createLocation,
  getMove,
  inventoryDeps,
  inventoryOperations,
  inventoryQueries,
  itemUnitUsage,
  listLocations,
  listMoves,
  listStockItems,
  stockLevels,
  trackItem,
} from './operations'
import { inventoryAddedColumns, inventoryTables } from './schema'
import type {
  CountInput,
  CreateLocationInput,
  InventoryModuleOptions,
  InventoryVerifyResult,
  IssueInput,
  ListMovesFilter,
  Location,
  Move,
  ReceiveInput,
  StockItem,
  StockLevel,
  StockLevelsFilter,
  TransferInput,
} from './types'

/** Stock by location at moving-average cost. Every method runs a command or query. */
export interface InventoryService {
  createLocation(ctx: Ctx, input: CreateLocationInput): Promise<Location>
  listLocations(ctx: Ctx): Promise<Location[]>
  /** Start tracking a catalog item's stock. Tracking twice changes nothing. */
  track(ctx: Ctx, itemId: string): Promise<StockItem>
  items(ctx: Ctx, itemIds?: readonly string[]): Promise<StockItem[]>
  levels(ctx: Ctx, filter?: StockLevelsFilter): Promise<StockLevel[]>
  receive(ctx: Ctx, input: ReceiveInput): Promise<Move>
  issue(ctx: Ctx, input: IssueInput): Promise<Move>
  transfer(ctx: Ctx, input: TransferInput): Promise<Move>
  count(ctx: Ctx, input: CountInput): Promise<Move>
  reverse(
    ctx: Ctx,
    moveId: string,
    input: { reason: string; occurredOn?: string; idempotencyKey?: string },
  ): Promise<Move>
  getMove(ctx: Ctx, moveId: string): Promise<Move>
  moves(ctx: Ctx, filter?: ListMovesFilter): Promise<Move[]>
  verify(ctx: Ctx): Promise<InventoryVerifyResult>
}

export function inventory(options: InventoryModuleOptions = {}): ModuleManifest<{
  inventory: (runtime: ModuleRuntime) => InventoryService
}> {
  const { receive, issue, transfer, count, reverse, verify, handlers } =
    inventoryOperations(options)
  const fromDocuments = options.fromDocuments !== false
  return defineModule({
    id: 'inventory',
    version: '0.1.0',
    deps: fromDocuments ? { ...inventoryDeps, documents: documentsApi } : inventoryDeps,
    tables: inventoryTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: [
      ...inventoryTables.flatMap((def) => tableMigrations(def)),
      ...inventoryAddedColumns.map(({ table, column }) => addColumnMigration(table, column)),
    ],
    provides: [itemUnitUsage],
    services: {
      inventory: (runtime: ModuleRuntime): InventoryService => ({
        createLocation: (ctx, input) => runtime.run(createLocation, ctx, input),
        listLocations: (ctx) => runtime.run(listLocations, ctx, {}),
        track: (ctx, itemId) => runtime.run(trackItem, ctx, { itemId }),
        items: (ctx, itemIds) =>
          runtime.run(listStockItems, ctx, itemIds === undefined ? {} : { itemIds: [...itemIds] }),
        levels: (ctx, filter = {}) => runtime.run(stockLevels, ctx, filter),
        receive: (ctx, input) => runtime.run(receive, ctx, input),
        issue: (ctx, input) => runtime.run(issue, ctx, input),
        transfer: (ctx, input) => runtime.run(transfer, ctx, input),
        count: (ctx, input) => runtime.run(count, ctx, input),
        reverse: (ctx, moveId, input) => runtime.run(reverse, ctx, { moveId, ...input }),
        getMove: (ctx, moveId) => runtime.run(getMove, ctx, { moveId }),
        moves: (ctx, filter = {}) => runtime.run(listMoves, ctx, filter),
        verify: (ctx) => runtime.run(verify, ctx, {}),
      }),
    },
    commands: [createLocation, trackItem, receive, issue, transfer, count, reverse],
    queries: [...inventoryQueries, verify],
    emits: ['inventory.location.created', 'inventory.item.tracked', 'inventory.moved'],
    listensTo: fromDocuments ? ['document.posted', 'document.voided'] : [],
    ...(fromDocuments ? { on: handlers } : {}),
    permissions: ['inventory.read', 'inventory.write', 'inventory.adjust'],
  })
}
