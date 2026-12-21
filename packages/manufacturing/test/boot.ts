import { audit } from '@pimacore/audit'
import { catalog } from '@pimacore/catalog'
import { type Actor, type Ctx, type Erp, Money } from '@pimacore/core'
import { bootErp, openSqlite, type TestDatabase } from '@pimacore/test-kit'
import { manufacturing } from '../src/index'

export function buildModules() {
  return [audit(), catalog(), manufacturing()] as const
}

export type MfgErp = Erp<ReturnType<typeof buildModules>>

export const PERMISSIONS: readonly string[] = [
  'manufacturing.read',
  'manufacturing.write',
  'catalog.read',
  'catalog.write',
  'audit.read',
]

export function bakeryCtx(actorId = 'u_baker', permissions: readonly string[] = PERMISSIONS): Ctx {
  const actor: Actor = { id: actorId, type: 'user', displayName: actorId }
  return { tenantId: 't_bakery', actor, permissions: new Set(permissions) }
}

export async function bootMfg(
  db: TestDatabase = openSqlite(),
): Promise<{ erp: MfgErp; db: TestDatabase }> {
  const erp = await bootErp({ db, modules: buildModules() })
  return { erp, db }
}

export interface Bakery {
  readonly flour: string
  readonly water: string
  readonly yeast: string
  readonly dough: string
  readonly loaf: string
  readonly box: string
  readonly delivery: string
}

/** A small bakery: flour by the kilo (also in bags and grams), dough as a sub-assembly, loaves as the product. */
export async function setUpBakery(erp: MfgErp, ctx: Ctx): Promise<Bakery> {
  const item = async (code: string, unit: string, kind: 'goods' | 'service' = 'goods') =>
    (
      await erp.catalog.create(ctx, {
        code,
        name: code,
        unit,
        unitPrice: Money.of(1_000n, 'UGX'),
        kind,
      })
    ).id
  const flour = await item('FLOUR', 'kg')
  const water = await item('WATER', 'litre')
  const yeast = await item('YEAST', 'kg')
  const dough = await item('DOUGH', 'kg')
  const loaf = await item('LOAF', 'unit')
  const box = await item('BOX', 'unit')
  const delivery = await item('DELIVERY', 'trip', 'service')
  await erp.catalog.defineItemUnit(ctx, flour, { unit: 'bag', factor: '50' })
  await erp.catalog.defineItemUnit(ctx, flour, { unit: 'g', factor: '0.001' })
  return { flour, water, yeast, dough, loaf, box, delivery }
}
