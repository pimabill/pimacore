import { type Ctx, Money } from '@pimacore/core'
import {
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { bootInventory, type InventoryErp, type Shop, setUpShop, storeCtx } from './boot'

const ugx = (amount: bigint) => Money.of(amount, 'UGX')

async function stock(erp: InventoryErp, ctx: Ctx, itemId: string) {
  const [item] = await erp.inventory.items(ctx, [itemId])
  if (item === undefined) throw new Error(`item ${itemId} not tracked`)
  return { quantity: item.quantity, value: item.value.amount, average: item.averageCost.amount }
}

async function level(erp: InventoryErp, ctx: Ctx, itemId: string, locationId: string) {
  const [row] = await erp.inventory.levels(ctx, { itemId, locationId })
  return row?.quantity ?? '0'
}

async function sugarItem(erp: InventoryErp, ctx: Ctx, code: string) {
  const item = await erp.catalog.create(ctx, {
    code,
    name: `Sugar ${code}`,
    unit: 'kg',
    unitPrice: ugx(4_500n),
  })
  await erp.catalog.defineItemUnit(ctx, item.id, { unit: 'bag', factor: '50' })
  await erp.catalog.defineItemUnit(ctx, item.id, { unit: 'g', factor: '0.001' })
  await erp.inventory.track(ctx, item.id)
  return item.id
}

/** A shop that buys sugar by the 50 kg bag and sells it by the kilo and the gram. */
async function unitsFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala, jinja } = shop.locations
  const sugar = await sugarItem(erp, ctx, 'SUG-A')
  const sugarByKilo = await sugarItem(erp, ctx, 'SUG-B')

  // Three bags at 200,000 a bag land as 150 kg worth 600,000.
  const received = await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-02',
    lines: [{ itemId: sugar, quantity: '3', unit: 'bag', unitCost: ugx(200_000n) }],
    idempotencyKey: 'grn-sugar-1',
  })
  expect(received.lines).toMatchObject([
    { quantity: '150', enteredUnit: 'bag', enteredQuantity: '3' },
  ])
  expect(received.lines[0]?.value.amount).toBe(600_000n)
  expect(await stock(erp, ctx, sugar)).toEqual({
    quantity: '150',
    value: 600_000n,
    average: 4_000n,
  })

  // The same purchase in kilos gives the same stock, value and average cost.
  await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-02',
    lines: [{ itemId: sugarByKilo, quantity: '150', unitCost: ugx(4_000n) }],
    idempotencyKey: 'grn-sugar-2',
  })
  expect(await stock(erp, ctx, sugarByKilo)).toEqual(await stock(erp, ctx, sugar))

  // A second delivery at another price moves the average the same way in either unit.
  await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-09',
    lines: [{ itemId: sugar, quantity: '1', unit: 'bag', unitCost: ugx(220_000n) }],
    idempotencyKey: 'grn-sugar-3',
  })
  await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-09',
    lines: [{ itemId: sugarByKilo, quantity: '50', unitCost: ugx(4_400n) }],
    idempotencyKey: 'grn-sugar-4',
  })
  expect(await stock(erp, ctx, sugar)).toEqual({
    quantity: '200',
    value: 820_000n,
    average: 4_100n,
  })
  expect(await stock(erp, ctx, sugarByKilo)).toEqual(await stock(erp, ctx, sugar))

  // Issued in a different unit than it was received in: 2,500 g is 2.5 kg at 4,100.
  const issued = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-10',
    lines: [{ itemId: sugar, quantity: '2500', unit: 'g' }],
    idempotencyKey: 'sale-1',
  })
  expect(issued.lines).toMatchObject([
    { quantity: '-2.5', enteredUnit: 'g', enteredQuantity: '-2500' },
  ])
  expect(issued.lines[0]?.value.amount).toBe(-10_250n)
  await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-10',
    lines: [{ itemId: sugarByKilo, quantity: '2.5' }],
    idempotencyKey: 'sale-1b',
  })
  expect(await stock(erp, ctx, sugar)).toEqual(await stock(erp, ctx, sugarByKilo))
  expect(await stock(erp, ctx, sugar)).toEqual({
    quantity: '197.5',
    value: 809_750n,
    average: 4_100n,
  })

  // A line without a unit is as before, with nothing entered.
  const plain = (
    await erp.inventory.getMove(
      ctx,
      (await erp.inventory.moves(ctx, { itemId: sugarByKilo }))[0]?.id ?? '',
    )
  ).lines[0]
  expect(plain).toMatchObject({ enteredUnit: null, enteredQuantity: null })

  // Naming the base unit is allowed and recorded.
  const kilo = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-10',
    lines: [{ itemId: sugar, quantity: '0.5', unit: 'kg' }],
    idempotencyKey: 'sale-2',
  })
  expect(kilo.lines[0]).toMatchObject({ quantity: '-0.5', enteredUnit: 'kg' })

  // Transfer in bags: both lines show what was typed.
  const moved = await erp.inventory.transfer(ctx, {
    fromLocationId: kampala,
    toLocationId: jinja,
    occurredOn: '2026-07-11',
    lines: [{ itemId: sugar, quantity: '1', unit: 'bag' }],
    idempotencyKey: 'tr-1',
  })
  expect(moved.lines).toMatchObject([
    { locationId: kampala, quantity: '-50', enteredUnit: 'bag', enteredQuantity: '-1' },
    { locationId: jinja, quantity: '50', enteredUnit: 'bag', enteredQuantity: '1' },
  ])
  expect(await level(erp, ctx, sugar, jinja)).toBe('50')
  expect(await level(erp, ctx, sugar, kampala)).toBe('147')

  // A count in bags: Jinja holds 50 kg and counts 0.5 bag, so 25 kg is lost.
  const counted = await erp.inventory.count(ctx, {
    locationId: jinja,
    occurredOn: '2026-07-12',
    lines: [{ itemId: sugar, counted: '0.5', unit: 'bag' }],
    idempotencyKey: 'count-1',
  })
  expect(counted.lines).toMatchObject([
    { quantity: '-25', enteredUnit: 'bag', enteredQuantity: '0.5' },
  ])
  expect(await level(erp, ctx, sugar, jinja)).toBe('25')

  // Stock found where the books show none takes its cost per base unit.
  const empty = await sugarItem(erp, ctx, 'SUG-C')
  const found = await erp.inventory.count(ctx, {
    locationId: jinja,
    occurredOn: '2026-07-12',
    lines: [{ itemId: empty, counted: '2', unit: 'bag', unitCost: ugx(4_000n) }],
    idempotencyKey: 'count-2',
  })
  expect(found.lines[0]).toMatchObject({
    quantity: '100',
    enteredUnit: 'bag',
    enteredQuantity: '2',
  })
  expect(found.lines[0]?.value.amount).toBe(400_000n)

  // A replay returns the original move; the same key in another unit is a different request.
  const replay = await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-02',
    lines: [{ itemId: sugar, quantity: '3', unit: 'bag', unitCost: ugx(200_000n) }],
    idempotencyKey: 'grn-sugar-1',
  })
  expect(replay.id).toBe(received.id)
  expect(replay.lines[0]).toMatchObject({ enteredUnit: 'bag', enteredQuantity: '3' })
  await expect(
    erp.inventory.receive(ctx, {
      locationId: kampala,
      occurredOn: '2026-07-02',
      lines: [{ itemId: sugar, quantity: '150', unit: 'kg', unitCost: ugx(4_000n) }],
      idempotencyKey: 'grn-sugar-1',
    }),
  ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

  // Refusals leave no move behind.
  const movesBefore = (await erp.inventory.moves(ctx, { limit: 500 })).length
  await expect(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: sugar, quantity: '0.0005', unit: 'g' }],
      idempotencyKey: 'bad-1',
    }),
  ).rejects.toMatchObject({ code: 'QUANTITY_PRECISION' })
  await expect(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: sugar, quantity: '1', unit: 'pallet' }],
      idempotencyKey: 'bad-2',
    }),
  ).rejects.toMatchObject({ code: 'UNIT_UNKNOWN' })
  await expect(
    erp.inventory.receive(ctx, {
      locationId: kampala,
      lines: [{ itemId: sugar, quantity: '1', unit: 'pallet', unitCost: ugx(1n) }],
      idempotencyKey: 'bad-3',
    }),
  ).rejects.toMatchObject({ code: 'UNIT_UNKNOWN' })
  await expect(
    erp.inventory.count(ctx, {
      locationId: kampala,
      lines: [{ itemId: sugar, counted: '1', unit: 'pallet' }],
      idempotencyKey: 'bad-4',
    }),
  ).rejects.toMatchObject({ code: 'UNIT_UNKNOWN' })
  await expect(
    erp.inventory.transfer(ctx, {
      fromLocationId: kampala,
      toLocationId: jinja,
      lines: [{ itemId: sugar, quantity: '1', unit: 'pallet' }],
      idempotencyKey: 'bad-5',
    }),
  ).rejects.toMatchObject({ code: 'UNIT_UNKNOWN' })
  expect((await erp.inventory.moves(ctx, { limit: 500 })).length).toBe(movesBefore)

  // A used unit cannot be removed or changed, even after its move is reversed.
  await expect(erp.catalog.removeItemUnit(ctx, sugar, 'bag')).rejects.toMatchObject({
    code: 'UNIT_IN_USE',
  })
  await expect(erp.catalog.removeItemUnit(ctx, sugar, 'g')).rejects.toMatchObject({
    code: 'UNIT_IN_USE',
  })
  await expect(
    erp.catalog.defineItemUnit(ctx, sugar, { unit: 'bag', factor: '25' }),
  ).rejects.toMatchObject({ code: 'UNIT_IN_USE' })
  await erp.catalog.defineItemUnit(ctx, sugar, { unit: 'bag', factor: '50' })
  await erp.inventory.reverse(ctx, issued.id, { reason: 'Sale cancelled' })
  await expect(erp.catalog.removeItemUnit(ctx, sugar, 'g')).rejects.toMatchObject({
    code: 'UNIT_IN_USE',
  })

  // A unit no move used can go, and then cannot be used.
  await erp.catalog.defineItemUnit(ctx, sugar, { unit: 'sack', factor: '100' })
  expect(await erp.catalog.removeItemUnit(ctx, sugar, 'sack')).toEqual({ removed: true })
  await expect(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: sugar, quantity: '1', unit: 'sack' }],
      idempotencyKey: 'bad-6',
    }),
  ).rejects.toMatchObject({ code: 'UNIT_UNKNOWN' })
  // Another item's use of a unit name does not hold this item's unit.
  await erp.catalog.defineItemUnit(ctx, shop.items.cable, { unit: 'bag', factor: '10' })
  expect(await erp.catalog.removeItemUnit(ctx, shop.items.cable, 'bag')).toEqual({ removed: true })

  // The books still agree with the shelves.
  expect((await erp.inventory.verify(ctx)).issues).toEqual([])
}

async function run(db: TestDatabase): Promise<void> {
  const { erp } = await bootInventory(db)
  try {
    const ctx = storeCtx()
    await unitsFlow(erp, ctx, await setUpShop(erp, ctx))
  } finally {
    await db.close()
  }
}

describe('stock in other units on sqlite', () => {
  it('converts at the boundary, keeps what was typed, and protects used units', async () => {
    await run(openSqlite())
  })

  it('leaves tenants who define no units exactly as before', async () => {
    const { erp, db } = await bootInventory()
    try {
      const ctx = storeCtx()
      const shop = await setUpShop(erp, ctx)
      const move = await erp.inventory.receive(ctx, {
        locationId: shop.locations.kampala,
        lines: [{ itemId: shop.items.router, quantity: '2', unitCost: ugx(300_000n) }],
        idempotencyKey: 'plain',
      })
      expect(move.lines[0]).toMatchObject({ enteredUnit: null, enteredQuantity: null })
      expect(await erp.catalog.listItemUnits(ctx, shop.items.router)).toEqual([])
    } finally {
      await db.close()
    }
  })
})

describe.skipIf(engineUrls.postgres === undefined)('stock in other units on postgres', () => {
  it('converts at the boundary, keeps what was typed, and protects used units', async () => {
    if (engineUrls.postgres !== undefined) await run(await openPostgres(engineUrls.postgres))
  }, 120_000)
})

describe.skipIf(engineUrls.mysql === undefined)('stock in other units on mysql', () => {
  it('converts at the boundary, keeps what was typed, and protects used units', async () => {
    if (engineUrls.mysql !== undefined) await run(await openMysql(engineUrls.mysql))
  }, 120_000)
})
