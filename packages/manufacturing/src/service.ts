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
import { manufacturingTables } from './schema'
import type { Bom, CreateBomInput, Explosion, ListBomsFilter } from './types'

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
      }),
    },
    commands: manufacturingCommands,
    queries: manufacturingQueries,
    emits: ['manufacturing.bom.created', 'manufacturing.bom.activated'],
    listensTo: [],
    permissions: ['manufacturing.read', 'manufacturing.write'],
  })
}
