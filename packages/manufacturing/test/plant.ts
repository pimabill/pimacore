import { audit } from '@pimacore/audit'
import { catalog } from '@pimacore/catalog'
import { type Actor, type Ctx, type Erp, FixedClock, Money } from '@pimacore/core'
import { inventory } from '@pimacore/inventory'
import { ledger } from '@pimacore/ledger'
import { settings } from '@pimacore/settings'
import { bootErp, type TestDatabase } from '@pimacore/test-kit'
import { manufacturing } from '../src/index'

export const TODAY = '2026-09-01'

export function buildPlantModules() {
  return [
    audit(),
    catalog(),
    ledger(),
    settings(),
    inventory({ fromDocuments: false }),
    manufacturing(),
  ] as const
}

export type PlantErp = Erp<ReturnType<typeof buildPlantModules>>

const PERMISSIONS: readonly string[] = [
  'manufacturing.read',
  'manufacturing.write',
  'manufacturing.produce',
  'inventory.read',
  'inventory.write',
  'inventory.adjust',
  'catalog.read',
  'catalog.write',
  'settings.read',
  'settings.write',
  'ledger.read',
  'ledger.post',
  'ledger.reverse',
  'ledger.account.write',
  'ledger.period.write',
  'audit.read',
]

export function plantCtx(permissions: readonly string[] = PERMISSIONS): Ctx {
  const actor: Actor = { id: 'u_foreman', type: 'user', displayName: 'u_foreman' }
  return { tenantId: 't_bakery', actor, permissions: new Set(permissions) }
}

export interface PlantOptions {
  readonly costing?: 'moving_average' | 'fifo'
  /** Leave the work in progress account unset. */
  readonly noWip?: boolean
  /** Leave the waste account unset, so waste stays in the cost of the goods. */
  readonly noWasteAccount?: boolean
  /** Leave the overhead account unset. */
  readonly noOverheadAccount?: boolean
}

export interface Plant {
  readonly erp: PlantErp
  readonly ctx: Ctx
  readonly location: string
  readonly accounts: Record<
    | 'inventory'
    | 'purchases'
    | 'adjust'
    | 'cogs'
    | 'wip'
    | 'overhead'
    | 'waste'
    | 'clearing'
    | 'shortage',
    string
  >
  readonly items: Record<'flour' | 'yeast' | 'water' | 'dough' | 'loaf' | 'box', string>
}

export const ugx = (amount: bigint) => Money.of(amount, 'UGX')

/** A bakery with one store, stock accounts and a work in progress account, and tracked goods. */
export async function setUpPlant(db: TestDatabase, options: PlantOptions = {}): Promise<Plant> {
  const erp = await bootErp({
    db,
    modules: buildPlantModules(),
    clock: new FixedClock(`${TODAY}T08:00:00Z`),
  })
  const ctx = plantCtx()
  const account = async (code: string, type: 'asset' | 'expense' | 'liability') =>
    (
      await erp.ledger.createAccount(ctx, {
        code,
        name: code,
        type,
        normalBalance: type === 'liability' ? 'credit' : 'debit',
        currency: 'UGX',
      })
    ).id
  const accounts = {
    inventory: await account('1300', 'asset'),
    wip: await account('1350', 'asset'),
    purchases: await account('5200', 'expense'),
    adjust: await account('5100', 'expense'),
    cogs: await account('5000', 'expense'),
    overhead: await account('2900', 'liability'),
    waste: await account('5300', 'expense'),
    clearing: await account('2300', 'liability'),
    shortage: await account('5400', 'expense'),
  }
  await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
  await erp.settings.set(ctx, 'inventory.asset_account_id', accounts.inventory)
  await erp.settings.set(ctx, 'inventory.cogs_account_id', accounts.cogs)
  await erp.settings.set(ctx, 'inventory.adjustment_account_id', accounts.adjust)
  await erp.settings.set(ctx, 'inventory.purchases_account_id', accounts.purchases)
  await erp.settings.set(ctx, 'inventory.shortfall_clearing_account_id', accounts.clearing)
  await erp.settings.set(ctx, 'inventory.shortage_account_id', accounts.shortage)
  if (options.costing !== undefined) {
    await erp.settings.set(ctx, 'inventory.costing', options.costing)
  }
  if (options.noWip !== true) {
    await erp.settings.set(ctx, 'manufacturing.wip_account_id', accounts.wip)
  }
  if (options.noOverheadAccount !== true) {
    await erp.settings.set(ctx, 'manufacturing.overhead_account_id', accounts.overhead)
  }
  if (options.noWasteAccount !== true) {
    await erp.settings.set(ctx, 'manufacturing.waste_account_id', accounts.waste)
  }
  const location = (await erp.inventory.createLocation(ctx, { code: 'MILL', name: 'Mill store' }))
    .id
  const item = async (code: string, unit: string) => {
    const created = await erp.catalog.create(ctx, {
      code,
      name: code,
      unit,
      unitPrice: ugx(1_000n),
      kind: 'goods',
    })
    await erp.inventory.track(ctx, created.id)
    return created.id
  }
  const items = {
    flour: await item('FLOUR', 'kg'),
    yeast: await item('YEAST', 'kg'),
    water: await item('WATER', 'litre'),
    dough: await item('DOUGH', 'kg'),
    loaf: await item('LOAF', 'unit'),
    box: await item('BOX', 'unit'),
  }
  return { erp, ctx, location, accounts, items }
}

let counter = 0

/** Put stock on the shelf at a cost per base unit. */
export async function stock(
  plant: Plant,
  itemId: string,
  quantity: string,
  unitCost: bigint,
  lot?: { code: string; expiresOn?: string },
): Promise<void> {
  counter += 1
  await plant.erp.inventory.receive(plant.ctx, {
    locationId: plant.location,
    idempotencyKey: `stock-${counter}`,
    lines: [
      {
        itemId,
        quantity,
        unitCost: ugx(unitCost),
        ...(lot === undefined ? {} : { lot: lot.code }),
        ...(lot?.expiresOn === undefined ? {} : { expiresOn: lot.expiresOn }),
      },
    ],
  })
}

/** An account's balance in UGX, positive for a net debit. */
export async function balance(plant: Plant, accountId: string): Promise<bigint> {
  return BigInt(
    (await plant.erp.ledger.balanceAsOf(plant.ctx, accountId, '2026-12-31', 'UGX')).amount,
  )
}

/** Quantity and value of an item, for before and after comparisons. */
export async function holds(plant: Plant, itemId: string): Promise<[string, bigint]> {
  const [row] = await plant.erp.inventory.items(plant.ctx, [itemId])
  return [row?.quantity ?? '?', row?.value.amount ?? -1n]
}

/** A recipe: ten loaves from 5 kg of flour and 0.1 kg of yeast. */
export async function loafRecipe(plant: Plant): Promise<string> {
  return (
    await plant.erp.manufacturing.createBom(plant.ctx, {
      itemId: plant.items.loaf,
      outputQuantity: '10',
      lines: [
        { componentItemId: plant.items.flour, quantity: '5' },
        { componentItemId: plant.items.yeast, quantity: '0.1' },
      ],
      activate: true,
    })
  ).id
}

let orders = 0

export async function plan(plant: Plant, itemId: string, quantity: string, number?: string) {
  orders += 1
  return plant.erp.manufacturing.planProduction(plant.ctx, {
    itemId,
    locationId: plant.location,
    quantity,
    idempotencyKey: `plan-${orders}`,
    ...(number === undefined ? {} : { number }),
  })
}
