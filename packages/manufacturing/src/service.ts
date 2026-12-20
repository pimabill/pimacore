import { type Ctx, defineModule, type ModuleManifest, type ModuleRuntime } from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import {
  activateBom,
  createBom,
  explodeBom,
  getBom,
  listBoms,
  manufacturingCommands,
  manufacturingDeps,
  manufacturingQueries,
} from './operations'
import {
  completeProduction,
  getProductionOrder,
  listProductionOrders,
  planProduction,
  productionCommands,
  productionQueries,
  reverseProduction,
} from './production'
import { manufacturingTables } from './schema'
import type {
  Bom,
  CompleteProductionInput,
  CreateBomInput,
  Explosion,
  ListBomsFilter,
  ListProductionOrdersFilter,
  PlanProductionInput,
  ProductionOrder,
  ReverseProductionInput,
} from './types'

/** Multi-level bills of materials. Every method runs a command or query. */
export interface ManufacturingService {
  /** Add a version of an item's recipe. It stays inactive unless `activate` is set. */
  createBom(ctx: Ctx, input: CreateBomInput): Promise<Bom>
  /** Make a version the item's active one. Refused with `BOM_CYCLE` when an item would contain itself. */
  activateBom(ctx: Ctx, bomId: string): Promise<Bom>
  getBom(ctx: Ctx, bomId: string): Promise<Bom>
  boms(ctx: Ctx, filter?: ListBomsFilter): Promise<Bom[]>
  /** Raw needs, in base units with scrap applied and sub-assemblies expanded, for `quantity` of an item. */
  explodeBom(ctx: Ctx, itemId: string, quantity: string): Promise<Explosion>
  /** Plan a run of an item's recipe. The recipe version is fixed now. Idempotent on `idempotencyKey`. */
  planProduction(ctx: Ctx, input: PlanProductionInput): Promise<ProductionOrder>
  /**
   * Take the components out and bring the finished goods in, in one step, at the components' cost plus
   * overhead over the good quantity. Work in progress nets to zero. Idempotent on `idempotencyKey`.
   */
  completeProduction(ctx: Ctx, input: CompleteProductionInput): Promise<ProductionOrder>
  /** Undo a completed order: goods out, components back. Idempotent on `idempotencyKey`. */
  reverseProduction(ctx: Ctx, input: ReverseProductionInput): Promise<ProductionOrder>
  productionOrder(ctx: Ctx, orderId: string): Promise<ProductionOrder>
  productionOrders(ctx: Ctx, filter?: ListProductionOrdersFilter): Promise<ProductionOrder[]>
}

export function manufacturing(): ModuleManifest<{
  manufacturing: (runtime: ModuleRuntime) => ManufacturingService
}> {
  return defineModule({
    id: 'manufacturing',
    version: '0.1.0',
    deps: manufacturingDeps,
    tables: manufacturingTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: manufacturingTables.flatMap((def) => tableMigrations(def)),
    services: {
      manufacturing: (runtime: ModuleRuntime): ManufacturingService => ({
        createBom: (ctx, input) => runtime.run(createBom, ctx, input),
        activateBom: (ctx, bomId) => runtime.run(activateBom, ctx, { bomId }),
        getBom: (ctx, bomId) => runtime.run(getBom, ctx, { bomId }),
        boms: (ctx, filter = {}) => runtime.run(listBoms, ctx, filter),
        explodeBom: (ctx, itemId, quantity) => runtime.run(explodeBom, ctx, { itemId, quantity }),
        planProduction: (ctx, input) => runtime.run(planProduction, ctx, input),
        completeProduction: (ctx, input) => runtime.run(completeProduction, ctx, input),
        reverseProduction: (ctx, input) => runtime.run(reverseProduction, ctx, input),
        productionOrder: (ctx, orderId) => runtime.run(getProductionOrder, ctx, { orderId }),
        productionOrders: (ctx, filter = {}) => runtime.run(listProductionOrders, ctx, filter),
      }),
    },
    commands: [...manufacturingCommands, ...productionCommands],
    queries: [...manufacturingQueries, ...productionQueries],
    emits: [
      'manufacturing.bom.created',
      'manufacturing.bom.activated',
      'manufacturing.order.planned',
      'manufacturing.order.completed',
      'manufacturing.order.reversed',
    ],
    listensTo: [],
    permissions: ['manufacturing.read', 'manufacturing.write', 'manufacturing.produce'],
  })
}
