import {
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import type { ProductionOrder } from '../src/index'
import {
  balance,
  holds,
  loafRecipe,
  type Plant,
  plan,
  setUpPlant,
  stock,
  TODAY,
  ugx,
} from './plant'

type Scenario = (db: TestDatabase) => Promise<void>

async function expectCode(work: Promise<unknown>, code: string): Promise<void> {
  await expect(work).rejects.toMatchObject({ code })
}

/** What the books must say after any production: work in progress is empty and stock reconciles to the ledger. */
async function expectBooksSound(plant: Plant): Promise<void> {
  expect(await balance(plant, plant.accounts.wip)).toBe(0n)
  expect((await plant.erp.inventory.verify(plant.ctx)).issues).toEqual([])
}

/** An order without its timestamps, which a host in another time zone may read back shifted. */
const settled = ({ createdAt, updatedAt, ...rest }: ProductionOrder) => rest

const complete = (
  plant: Plant,
  orderId: string,
  producedQuantity: string,
  extra: Record<string, unknown> = {},
  key = `complete-${orderId}`,
) =>
  plant.erp.manufacturing.completeProduction(plant.ctx, {
    orderId,
    producedQuantity,
    idempotencyKey: key,
    ...extra,
  })

/** 8 good and 2 lost loaves, a kilo of flour beyond the recipe, and 5,000 of overhead; then undone. */
async function wasteAndOverhead(db: TestDatabase, withWasteAccount: boolean): Promise<void> {
  const plant = await setUpPlant(db, { noWasteAccount: !withWasteAccount })
  const { erp, ctx, items } = plant
  await stock(plant, items.flour, '100', 2_000n)
  await stock(plant, items.yeast, '10', 30_000n)
  await loafRecipe(plant)
  const order = await plan(plant, items.loaf, '10')
  // The recipe's flour (5 kg) and yeast (0.1 kg) for all 10, plus 1 kg of flour: 15,000. With overhead, 20,000.
  const done = await complete(plant, order.id, '8', {
    wasteQuantity: '2',
    extraComponents: [{ itemId: items.flour, quantity: '1' }],
    overhead: ugx(5_000n),
  })
  expect(done).toMatchObject({ producedQuantity: '8', wasteQuantity: '2' })
  expect(await holds(plant, items.flour)).toEqual(['94', 188_000n])
  expect(await balance(plant, plant.accounts.overhead)).toBe(-5_000n)
  if (withWasteAccount) {
    // The extra kilo (2,000) and 2 of 10 loaves' share of the rest (18,000 × 0.2 = 3,600) are expensed.
    expect(await balance(plant, plant.accounts.waste)).toBe(5_600n)
    expect(await holds(plant, items.loaf)).toEqual(['8', 14_400n])
  } else {
    expect(await balance(plant, plant.accounts.waste)).toBe(0n)
    expect(await holds(plant, items.loaf)).toEqual(['8', 20_000n])
  }
  await expectBooksSound(plant)

  // Undoing it empties the goods and gives everything back, entries included.
  await erp.manufacturing.reverseProduction(ctx, {
    orderId: order.id,
    reason: 'Count was wrong',
    idempotencyKey: 'undo',
  })
  expect(await holds(plant, items.flour)).toEqual(['100', 200_000n])
  expect(await holds(plant, items.yeast)).toEqual(['10', 300_000n])
  expect(await holds(plant, items.loaf)).toEqual(['0', 0n])
  expect(await balance(plant, plant.accounts.overhead)).toBe(0n)
  expect(await balance(plant, plant.accounts.waste)).toBe(0n)
  await expectBooksSound(plant)
}

const scenarios: Record<string, Scenario> = {
  'settles loaves sold before they were baked, and keeps work in progress at zero': async (db) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items, accounts } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.yeast, '10', 30_000n)
    await stock(plant, items.loaf, '1', 1_000n)
    await loafRecipe(plant)
    // Five loaves are sold, one on the shelf and four before they were baked.
    const sale = await erp.inventory.issue(ctx, {
      locationId: plant.location,
      lines: [{ itemId: items.loaf, quantity: '5' }],
      shortfall: 'record',
      idempotencyKey: 'sale-5',
    })
    const [owed] = await erp.inventory.shortfalls.list(ctx, { status: 'open' })
    expect(owed).toMatchObject({ itemId: items.loaf, quantity: '4', moveId: sale.id })
    expect(owed?.openValue.amount).toBe(4_000n)
    expect(await balance(plant, accounts.clearing)).toBe(-4_000n)

    // The ten loaves cost 13,000: the four sold are settled at 1,300 each and six are stocked.
    const order = await plan(plant, items.loaf, '10')
    await complete(plant, order.id, '10')
    const [settledShortfall] = await erp.inventory.shortfalls.list(ctx, { status: 'settled' })
    expect(settledShortfall?.settledValue.amount).toBe(5_200n)
    expect(await holds(plant, items.loaf)).toEqual(['6', 7_800n])
    expect(await balance(plant, accounts.clearing)).toBe(0n)
    // One loaf at 1,000 and four at 1,300 are the cost of the five sold.
    expect(await balance(plant, accounts.cogs)).toBe(6_200n)
    await expectBooksSound(plant)

    // Undoing the order opens the shortfall again and leaves work in progress at zero.
    await erp.manufacturing.reverseProduction(ctx, {
      orderId: order.id,
      reason: 'Wrong recipe',
      idempotencyKey: 'undo-order',
    })
    const [again] = await erp.inventory.shortfalls.list(ctx, { status: 'open' })
    expect(again).toMatchObject({ quantity: '4' })
    expect(again?.openValue.amount).toBe(4_000n)
    expect(await balance(plant, accounts.clearing)).toBe(-4_000n)
    expect(await balance(plant, accounts.cogs)).toBe(5_000n)
    expect(await holds(plant, items.loaf)).toEqual(['0', 0n])
    await expectBooksSound(plant)
  },

  'completes with untracked components under moving average': async (db) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.yeast, '10', 30_000n)
    await loafRecipe(plant)

    const planned = await plan(plant, items.loaf, '7')
    expect(planned).toMatchObject({ status: 'planned', plannedQuantity: '7', number: 'PO-000001' })
    // 7 loaves: 3.5 kg flour (7,000) and 0.07 kg yeast (2,100), plus 1,000 overhead, over 7 loaves.
    const done = await complete(plant, planned.id, '7', { overhead: ugx(1_000n) })
    expect(done).toMatchObject({
      status: 'completed',
      producedQuantity: '7',
      wasteQuantity: '0',
      overheadMinor: '1000',
      completedOn: TODAY,
      currency: 'UGX',
    })
    expect(await holds(plant, items.flour)).toEqual(['96.5', 193_000n])
    expect(await holds(plant, items.yeast)).toEqual(['9.93', 297_900n])
    // The whole 10,100 lands in the goods; none is lost to rounding.
    expect(await holds(plant, items.loaf)).toEqual(['7', 10_100n])
    expect(await balance(plant, plant.accounts.overhead)).toBe(-1_000n)
    await expectBooksSound(plant)

    const moves = await erp.inventory.moves(ctx, {
      sourceType: 'production_order',
      sourceId: planned.id,
    })
    expect(moves.map((move) => move.kind).sort()).toEqual(['issue', 'receipt'])
    expect(moves.every((move) => move.reference === 'PO-000001')).toBe(true)
    expect([done.issueMoveId, done.receiptMoveId].sort()).toEqual(moves.map((m) => m.id).sort())
    expect((await erp.manufacturing.productionOrder(ctx, planned.id)).status).toBe('completed')
    expect(await erp.manufacturing.productionOrders(ctx, { status: 'planned' })).toEqual([])
  },

  'picks lot-tracked components first-expired-first and carries the earliest expiry': async (
    db,
  ) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items } = plant
    await erp.inventory.setTracking(ctx, { itemId: items.flour, tracking: 'lot_expiry' })
    await erp.inventory.setTracking(ctx, { itemId: items.loaf, tracking: 'lot_expiry' })
    await stock(plant, items.flour, '30', 2_000n, { code: 'F-A', expiresOn: '2027-03-01' })
    await stock(plant, items.flour, '100', 2_500n, { code: 'F-B', expiresOn: '2027-06-01' })
    await stock(plant, items.flour, '50', 1_000n, { code: 'F-OLD', expiresOn: '2026-08-01' })
    await stock(plant, items.yeast, '10', 30_000n)
    await loafRecipe(plant)

    // 70 loaves need 35 kg: all of F-A, then 5 kg of F-B. The expired lot is never picked.
    const first = await plan(plant, items.loaf, '70')
    const one = await complete(plant, first.id, '70')
    expect(one.lotCode).toBe('PO-000001')
    const lots = await erp.inventory.stockByLot(ctx, { itemId: items.flour })
    expect(Object.fromEntries(lots.map((lot) => [lot.code, lot.quantity]))).toEqual({
      'F-B': '95',
      'F-OLD': '50',
    })
    const loaves = await erp.inventory.stockByLot(ctx, { itemId: items.loaf })
    expect(loaves).toHaveLength(1)
    expect(loaves[0]).toMatchObject({ code: 'PO-000001', quantity: '70', expiresOn: '2027-03-01' })
    await expectBooksSound(plant)

    // The next run draws on F-B only, so its goods carry F-B's expiry; the lot code can be chosen.
    const second = await plan(plant, items.loaf, '20')
    await complete(plant, second.id, '20', { lot: 'BATCH-7' })
    const next = (await erp.inventory.stockByLot(ctx, { itemId: items.loaf })).find(
      (lot) => lot.code === 'BATCH-7',
    )
    expect(next).toMatchObject({ quantity: '20', expiresOn: '2027-06-01' })

    // An expiry given on completion wins.
    const third = await plan(plant, items.loaf, '10')
    await complete(plant, third.id, '10', { expiresOn: '2026-12-24' })
    const given = (await erp.inventory.stockByLot(ctx, { itemId: items.loaf })).find(
      (lot) => lot.code === 'PO-000003',
    )
    expect(given?.expiresOn).toBe('2026-12-24')
    expect((await holds(plant, items.loaf))[0]).toBe('100')
    await expectBooksSound(plant)
  },

  'refuses finished goods that need an expiry none of the components gives, and writes nothing':
    async (db) => {
      const plant = await setUpPlant(db)
      const { erp, ctx, items } = plant
      await erp.inventory.setTracking(ctx, { itemId: items.loaf, tracking: 'lot_expiry' })
      await stock(plant, items.flour, '100', 2_000n)
      await stock(plant, items.yeast, '10', 30_000n)
      await loafRecipe(plant)
      const order = await plan(plant, items.loaf, '10')
      const before = (await erp.inventory.moves(ctx, { limit: 100 })).length

      // The components are taken before the goods are received, inside one host transaction:
      // when the receipt is refused, the whole command is undone.
      await db.inTransaction(async (tx) => {
        const inside = { ...plant, erp: erp.withTx(tx) }
        await expectCode(complete(inside, order.id, '10'), 'EXPIRY_REQUIRED')
        expect(await holds(inside, items.flour)).toEqual(['100', 200_000n])
        expect((await inside.erp.inventory.moves(ctx, { limit: 100 })).length).toBe(before)
        expect((await inside.erp.manufacturing.productionOrder(ctx, order.id)).status).toBe(
          'planned',
        )
        expect(await balance(inside, plant.accounts.wip)).toBe(0n)
      })
      expect(await holds(plant, items.flour)).toEqual(['100', 200_000n])
      await expectBooksSound(plant)

      // Given an expiry, the same order completes.
      await complete(plant, order.id, '10', { expiresOn: '2026-12-31' }, 'again')
      expect((await erp.manufacturing.productionOrder(ctx, order.id)).status).toBe('completed')
    },

  'takes cost from the oldest layers under FIFO and undoes it exactly': async (db) => {
    const plant = await setUpPlant(db, { costing: 'fifo' })
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '10', 1_000n)
    await stock(plant, items.flour, '100', 3_000n)
    await stock(plant, items.yeast, '1', 30_000n)
    await loafRecipe(plant)
    // 20 loaves: 10 kg flour from the oldest layer (10,000) and 0.2 kg yeast (6,000).
    const order = await plan(plant, items.loaf, '20')
    await complete(plant, order.id, '20')
    expect(await holds(plant, items.loaf)).toEqual(['20', 16_000n])
    expect(await holds(plant, items.flour)).toEqual(['100', 300_000n])
    await expectBooksSound(plant)

    await erp.manufacturing.reverseProduction(ctx, {
      orderId: order.id,
      reason: 'Wrong recipe',
      idempotencyKey: 'undo',
    })
    expect(await holds(plant, items.flour)).toEqual(['110', 310_000n])
    expect(await holds(plant, items.yeast)).toEqual(['1', 30_000n])
    expect(await holds(plant, items.loaf)).toEqual(['0', 0n])
    await expectBooksSound(plant)
  },

  'consumes a sub-assembly from stock in a multi-level recipe': async (db) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.water, '100', 500n)
    await stock(plant, items.box, '100', 200n)
    // 4 kg of dough: 2 kg flour and 1 litre of water.
    await erp.manufacturing.createBom(ctx, {
      itemId: items.dough,
      outputQuantity: '4',
      lines: [
        { componentItemId: items.flour, quantity: '2' },
        { componentItemId: items.water, quantity: '1' },
      ],
      activate: true,
    })
    // A loaf: 0.5 kg dough with 20% scrap, 0.05 kg flour and a box.
    await erp.manufacturing.createBom(ctx, {
      itemId: items.loaf,
      lines: [
        { componentItemId: items.dough, quantity: '0.5', scrapPercent: '20' },
        { componentItemId: items.flour, quantity: '0.05' },
        { componentItemId: items.box, quantity: '1' },
      ],
      activate: true,
    })

    // 8 kg of dough costs 4 kg flour (8,000) and 2 litres of water (1,000).
    const doughOrder = await plan(plant, items.dough, '8')
    await complete(plant, doughOrder.id, '8')
    expect(await holds(plant, items.dough)).toEqual(['8', 9_000n])

    // 10 loaves take 6 kg of that dough from stock (6,750), 0.5 kg flour (1,000) and 10 boxes (2,000).
    const loafOrder = await plan(plant, items.loaf, '10')
    await complete(plant, loafOrder.id, '10')
    expect(await holds(plant, items.dough)).toEqual(['2', 2_250n])
    expect(await holds(plant, items.loaf)).toEqual(['10', 9_750n])
    expect(await holds(plant, items.flour)).toEqual(['95.5', 191_000n])

    // 20 more would need 12 kg of dough and only 2 kg is left: the sub-assembly is not made on the spot.
    const tooMany = await plan(plant, items.loaf, '20')
    await expectCode(complete(plant, tooMany.id, '20'), 'INSUFFICIENT_STOCK')
    expect(await holds(plant, items.dough)).toEqual(['2', 2_250n])
    expect(await holds(plant, items.box)).toEqual(['90', 18_000n])
    await expectBooksSound(plant)
  },

  'carries overhead, and expenses waste when there is a waste account': (db) =>
    wasteAndOverhead(db, true),

  'keeps waste in the cost of the goods without a waste account': (db) =>
    wasteAndOverhead(db, false),

  'divides cost over the good quantity without losing a unit': async (db) => {
    const plant = await setUpPlant(db)
    const { items } = plant
    await stock(plant, items.flour, '1000', 1_001n)
    await stock(plant, items.yeast, '10', 30_007n)
    await loafRecipe(plant)
    // 13 good loaves and 7 lost, with a prime overhead. Flour 10 kg (10,010), yeast 0.2 kg (6,001),
    // overhead 1,013: 17,024. The 7 lost loaves take 7/20 of it, 5,958.4 rounded to 5,958.
    const order = await plan(plant, items.loaf, '13')
    await complete(plant, order.id, '13', { wasteQuantity: '7', overhead: ugx(1_013n) })
    expect(await holds(plant, items.loaf)).toEqual(['13', 11_066n])
    expect(await balance(plant, plant.accounts.waste)).toBe(5_958n)
    await expectBooksSound(plant)
  },

  'is idempotent on its keys': async (db) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.yeast, '10', 30_000n)
    await loafRecipe(plant)

    const base = {
      itemId: items.loaf,
      locationId: plant.location,
      quantity: '10',
      idempotencyKey: 'plan-key',
    }
    const order = await erp.manufacturing.planProduction(ctx, base)
    expect(settled(await erp.manufacturing.planProduction(ctx, base))).toEqual(settled(order))
    await expectCode(
      erp.manufacturing.planProduction(ctx, { ...base, quantity: '11' }),
      'IDEMPOTENCY_CONFLICT',
    )
    expect(await erp.manufacturing.productionOrders(ctx)).toHaveLength(1)
    // A number of your own is kept, and one in use is refused.
    const named = await plan(plant, items.loaf, '5', 'OVEN-1')
    expect(named.number).toBe('OVEN-1')
    await expectCode(plan(plant, items.loaf, '5', 'OVEN-1'), 'CONFLICT')

    const first = await complete(plant, order.id, '10', {}, 'done')
    const moves = (await erp.inventory.moves(ctx, { limit: 100 })).length
    const again = await complete(plant, order.id, '10', {}, 'done')
    expect(settled(again)).toEqual(settled(first))
    expect((await erp.inventory.moves(ctx, { limit: 100 })).length).toBe(moves)
    expect(await holds(plant, items.loaf)).toEqual(['10', 13_000n])
    await expectCode(complete(plant, order.id, '10', {}, 'other-key'), 'IDEMPOTENCY_CONFLICT')
    await expectCode(complete(plant, order.id, '9', {}, 'done'), 'IDEMPOTENCY_CONFLICT')

    const undo = { orderId: order.id, reason: 'Test', idempotencyKey: 'undo' }
    const reversed = await erp.manufacturing.reverseProduction(ctx, undo)
    const afterUndo = (await erp.inventory.moves(ctx, { limit: 100 })).length
    expect(settled(await erp.manufacturing.reverseProduction(ctx, undo))).toEqual(settled(reversed))
    expect((await erp.inventory.moves(ctx, { limit: 100 })).length).toBe(afterUndo)
    await expectCode(
      erp.manufacturing.reverseProduction(ctx, { ...undo, idempotencyKey: 'other' }),
      'IDEMPOTENCY_CONFLICT',
    )
    await expectCode(complete(plant, order.id, '10', {}, 'third'), 'PRODUCTION_ORDER_STATE')
    await expectBooksSound(plant)
  },

  'writes nothing when a component is short': async (db) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.yeast, '0.5', 30_000n)
    await loafRecipe(plant)
    const order = await plan(plant, items.loaf, '100')
    const before = (await erp.inventory.moves(ctx, { limit: 100 })).length
    // Flour is enough for 200 loaves, yeast for 50: the yeast shortage stops the whole order.
    const refused = complete(plant, order.id, '100')
    await expectCode(refused, 'INSUFFICIENT_STOCK')
    await expect(refused).rejects.toMatchObject({ fix: expect.stringContaining('Receive') })
    expect(await holds(plant, items.flour)).toEqual(['100', 200_000n])
    expect(await holds(plant, items.loaf)).toEqual(['0', 0n])
    expect((await erp.inventory.moves(ctx, { limit: 100 })).length).toBe(before)
    expect((await erp.manufacturing.productionOrder(ctx, order.id)).status).toBe('planned')
    await expectBooksSound(plant)
  },

  'reverses both moves, restores stock and value, and refuses when the goods are gone': async (
    db,
  ) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.yeast, '10', 30_000n)
    await loafRecipe(plant)
    const flour = await holds(plant, items.flour)
    const yeast = await holds(plant, items.yeast)

    const order = await plan(plant, items.loaf, '20')
    await complete(plant, order.id, '20', { overhead: ugx(2_000n) })
    // Sell the loaves: they can no longer go back.
    await erp.inventory.issue(ctx, {
      locationId: plant.location,
      lines: [{ itemId: items.loaf, quantity: '1' }],
      idempotencyKey: 'sale',
    })
    await expectCode(
      erp.manufacturing.reverseProduction(ctx, {
        orderId: order.id,
        reason: 'Mistake',
        idempotencyKey: 'undo-1',
      }),
      'INSUFFICIENT_STOCK',
    )
    expect((await erp.manufacturing.productionOrder(ctx, order.id)).status).toBe('completed')
    expect(await holds(plant, items.flour)).not.toEqual(flour)

    // Count the loaf back, and the order can be reversed.
    await erp.inventory.count(ctx, {
      locationId: plant.location,
      lines: [{ itemId: items.loaf, counted: '20', unitCost: ugx(1_000n) }],
      idempotencyKey: 'recount',
    })
    const reversed = await erp.manufacturing.reverseProduction(ctx, {
      orderId: order.id,
      reason: 'Mistake',
      idempotencyKey: 'undo-2',
    })
    expect(reversed.status).toBe('reversed')
    expect(await holds(plant, items.flour)).toEqual(flour)
    expect(await holds(plant, items.yeast)).toEqual(yeast)
    expect(await holds(plant, items.loaf)).toEqual(['0', 0n])
    expect(await balance(plant, plant.accounts.overhead)).toBe(0n)
    const sourced = await erp.inventory.moves(ctx, {
      sourceType: 'production_order',
      sourceId: order.id,
    })
    expect(sourced.map((move) => move.kind).sort()).toEqual([
      'issue',
      'receipt',
      'reversal',
      'reversal',
    ])
    // A planned order has nothing to undo.
    const idle = await plan(plant, items.loaf, '1')
    await expectCode(
      erp.manufacturing.reverseProduction(ctx, {
        orderId: idle.id,
        reason: 'x',
        idempotencyKey: 'undo-3',
      }),
      'PRODUCTION_ORDER_STATE',
    )
  },

  'fixes the recipe version when the order is planned': async (db) => {
    const plant = await setUpPlant(db)
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.yeast, '10', 30_000n)
    const v1 = await loafRecipe(plant)
    const order = await plan(plant, items.loaf, '10')
    expect(order.bomId).toBe(v1)
    // A new active version changes new orders, not the planned one.
    await erp.manufacturing.createBom(ctx, {
      itemId: items.loaf,
      outputQuantity: '10',
      lines: [{ componentItemId: items.flour, quantity: '50' }],
      activate: true,
    })
    await complete(plant, order.id, '10')
    expect(await holds(plant, items.flour)).toEqual(['95', 190_000n])
    expect((await plan(plant, items.loaf, '10')).bomId).not.toBe(v1)
    // Another item's recipe is refused, and so is an item without one.
    await expectCode(
      erp.manufacturing.planProduction(ctx, {
        itemId: items.dough,
        bomId: v1,
        locationId: plant.location,
        quantity: '1',
        idempotencyKey: 'wrong-bom',
      }),
      'INVALID_INPUT',
    )
    await expectCode(
      erp.manufacturing.planProduction(ctx, {
        itemId: items.box,
        locationId: plant.location,
        quantity: '1',
        idempotencyKey: 'no-bom',
      }),
      'NOT_FOUND',
    )
  },

  'needs its accounts and its own permission': async (db) => {
    const plant = await setUpPlant(db, { noWip: true, noOverheadAccount: true })
    const { erp, ctx, items } = plant
    await stock(plant, items.flour, '100', 2_000n)
    await stock(plant, items.yeast, '10', 30_000n)
    await loafRecipe(plant)
    const order = await plan(plant, items.loaf, '10')
    await expectCode(complete(plant, order.id, '10'), 'PRODUCTION_ACCOUNT_REQUIRED')
    await expectCode(
      complete(plant, order.id, '10', { wipAccountId: plant.accounts.wip, overhead: ugx(1n) }),
      'PRODUCTION_ACCOUNT_REQUIRED',
    )
    expect(await holds(plant, items.flour)).toEqual(['100', 200_000n])
    // The account can be named on the command instead.
    await complete(plant, order.id, '10', { wipAccountId: plant.accounts.wip }, 'with-wip')
    expect((await erp.manufacturing.productionOrder(ctx, order.id)).status).toBe('completed')
    const planner = { ...ctx, permissions: new Set(['manufacturing.read', 'manufacturing.write']) }
    const second = await erp.manufacturing.planProduction(planner, {
      itemId: items.loaf,
      locationId: plant.location,
      quantity: '1',
      idempotencyKey: 'by-planner',
    })
    await expectCode(
      erp.manufacturing.completeProduction(planner, {
        orderId: second.id,
        producedQuantity: '1',
        idempotencyKey: 'by-planner',
      }),
      'FORBIDDEN',
    )
  },
}

async function run(open: () => Promise<TestDatabase> | TestDatabase, scenario: Scenario) {
  const db = await open()
  try {
    await scenario(db)
  } finally {
    await db.close()
  }
}

describe('production orders on sqlite', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      await run(() => openSqlite(), scenario)
    })
  }
})

describe.skipIf(engineUrls.postgres === undefined)('production orders on postgres', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      const url = engineUrls.postgres
      if (url !== undefined) await run(() => openPostgres(url), scenario)
    }, 120_000)
  }
})

describe.skipIf(engineUrls.mysql === undefined)('production orders on mysql', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      const url = engineUrls.mysql
      if (url !== undefined) await run(() => openMysql(url), scenario)
    }, 120_000)
  }
})
