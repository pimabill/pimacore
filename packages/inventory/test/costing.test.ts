import { type Ctx, FixedClock, Money } from '@pimacore/core'
import {
  bootErp,
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { buildInventoryModules, type InventoryErp, type Shop, setUpShop, storeCtx } from './boot'

const ugx = (amount: bigint) => Money.of(amount, 'UGX')

async function expectCode(work: Promise<unknown>, code: string): Promise<void> {
  await expect(work).rejects.toMatchObject({ code })
}

const TODAY = '2026-09-01'

async function boot(db: TestDatabase, costing?: 'moving_average' | 'fifo') {
  const erp = await bootErp({
    db,
    modules: buildInventoryModules(),
    clock: new FixedClock(`${TODAY}T08:00:00Z`),
  })
  const ctx = storeCtx()
  const shop = await setUpShop(erp, ctx)
  if (costing !== undefined) await erp.settings.set(ctx, 'inventory.costing', costing)
  return { erp, ctx, shop }
}

type Work = (erp: InventoryErp, ctx: Ctx, shop: Shop) => Promise<void>

async function suite(db: TestDatabase, work: Work, costing?: 'moving_average' | 'fifo') {
  const { erp, ctx, shop } = await boot(db, costing)
  try {
    await work(erp, ctx, shop)
  } finally {
    await db.close()
  }
}

async function balance(erp: InventoryErp, ctx: Ctx, accountId: string): Promise<bigint> {
  return BigInt((await erp.ledger.balanceAsOf(ctx, accountId, '2026-12-31', 'UGX')).amount)
}

async function stock(erp: InventoryErp, ctx: Ctx, itemId: string) {
  const [item] = await erp.inventory.items(ctx, [itemId])
  if (item === undefined) throw new Error(`item ${itemId} is not tracked`)
  return { quantity: item.quantity, value: item.value.amount }
}

const values = (move: { lines: readonly { quantity: string; value: Money }[] }) =>
  move.lines.map((line) => [line.quantity, line.value.amount])

async function receive(
  erp: InventoryErp,
  ctx: Ctx,
  locationId: string,
  entry: {
    itemId: string
    quantity: string
    cost: bigint
    on: string
    lot?: string
    key?: string
  },
) {
  return erp.inventory.receive(ctx, {
    locationId,
    occurredOn: entry.on,
    lines: [
      {
        itemId: entry.itemId,
        quantity: entry.quantity,
        unitCost: ugx(entry.cost),
        ...(entry.lot === undefined ? {} : { lot: entry.lot }),
      },
    ],
    idempotencyKey: entry.key ?? `grn-${entry.itemId}-${entry.on}-${entry.quantity}-${entry.cost}`,
  })
}

async function issue(
  erp: InventoryErp,
  ctx: Ctx,
  locationId: string,
  itemId: string,
  quantity: string,
  key: string,
  on = '2026-08-01',
) {
  return erp.inventory.issue(ctx, {
    locationId,
    occurredOn: on,
    lines: [{ itemId, quantity }],
    idempotencyKey: key,
  })
}

async function lotItem(erp: InventoryErp, ctx: Ctx, code: string): Promise<string> {
  const item = await erp.catalog.create(ctx, {
    code,
    name: `Item ${code}`,
    unit: 'unit',
    unitPrice: ugx(5_000n),
  })
  await erp.inventory.track(ctx, item.id)
  await erp.inventory.setTracking(ctx, { itemId: item.id, tracking: 'lot' })
  return item.id
}

/** What the books must always say, under either costing method. */
async function expectTrue(erp: InventoryErp, ctx: Ctx, itemIds: readonly string[]) {
  const lots = await erp.inventory.stockByLot(ctx, { includeEmpty: true })
  for (const lot of lots) {
    expect(lot.value.amount >= 0n, `lot ${lot.code} is never worth less than nothing`).toBe(true)
    if (lot.quantity === '0') expect(lot.value.amount, `empty lot ${lot.code}`).toBe(0n)
  }
  for (const itemId of itemIds) {
    const [item] = await erp.inventory.items(ctx, [itemId])
    if (item?.tracking === 'none') continue
    const sum = lots
      .filter((lot) => lot.itemId === itemId)
      .reduce((total, lot) => total + lot.value.amount, 0n)
    expect(sum, `lots of ${itemId} add up to its value`).toBe(item?.value.amount)
  }
  const verified = await erp.inventory.verify(ctx)
  expect(verified.issues).toEqual([])
  expect(verified.valid).toBe(true)
}

/** The setting: moving average by default, FIFO by choice, and locked once the tenant has moved stock. */
async function settingFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { router } = shop.items
  const { kampala } = shop.locations
  expect(await erp.settings.get(ctx, 'inventory.costing')).toBeNull()

  await expectCode(erp.settings.set(ctx, 'inventory.costing', 'lifo'), 'INVALID_INPUT')
  await expectCode(erp.settings.set(ctx, 'inventory.costing', 7), 'INVALID_INPUT')
  await expectCode(erp.settings.set(ctx, 'inventory.costing', null), 'INVALID_INPUT')

  // Free to change while there are no moves, and to say again what is already so.
  await erp.settings.set(ctx, 'inventory.costing', 'fifo')
  await erp.settings.set(ctx, 'inventory.costing', 'moving_average')
  await erp.settings.set(ctx, 'inventory.costing', 'fifo')
  expect(await erp.settings.get(ctx, 'inventory.costing')).toBe('fifo')

  // Another tenant's moves do not lock this one, and its own do not lock another.
  const other = { ...ctx, tenantId: 't_other' }
  await erp.settings.set(other, 'inventory.costing', 'moving_average')

  await receive(erp, ctx, kampala, { itemId: router, quantity: '5', cost: 100n, on: '2026-07-01' })
  await expectCode(erp.settings.set(ctx, 'inventory.costing', 'moving_average'), 'COSTING_LOCKED')
  await erp.settings.set(ctx, 'inventory.costing', 'fifo')
  expect(await erp.settings.get(ctx, 'inventory.costing')).toBe('fifo')
  await erp.settings.set(other, 'inventory.costing', 'fifo')

  // An invalid value is still refused with moves, and other settings are free.
  await expectCode(erp.settings.set(ctx, 'inventory.costing', 'lifo'), 'INVALID_INPUT')
  await erp.settings.set(ctx, 'inventory.some_other_setting', 'x')
}

async function settingLockedFromDefault(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  await receive(erp, ctx, shop.locations.kampala, {
    itemId: shop.items.router,
    quantity: '5',
    cost: 100n,
    on: '2026-07-01',
  })
  // A tenant that never chose is on moving average, so FIFO is refused once it has moved stock.
  const error = await erp.settings.set(ctx, 'inventory.costing', 'fifo').catch((e: unknown) => e)
  expect(error).toMatchObject({ code: 'COSTING_LOCKED' })
  expect(String((error as { fix: string }).fix)).toMatch(/first stock move/)
  await erp.settings.set(ctx, 'inventory.costing', 'moving_average')
}

/** Issues take the oldest layers first and the journals post exactly what the layers held. */
async function layersFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { router } = shop.items
  const { kampala } = shop.locations
  const first = await receive(erp, ctx, kampala, {
    itemId: router,
    quantity: '10',
    cost: 100n,
    on: '2026-07-01',
  })
  await receive(erp, ctx, kampala, { itemId: router, quantity: '10', cost: 130n, on: '2026-07-02' })
  await receive(erp, ctx, kampala, { itemId: router, quantity: '10', cost: 170n, on: '2026-07-03' })
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '30', value: 4_000n })
  expect(first.lines[0]?.lotId).not.toBeNull()
  // The hidden layers are not lots.
  expect(await erp.inventory.stockByLot(ctx)).toEqual([])
  expect(await erp.inventory.stockByLot(ctx, { includeEmpty: true })).toEqual([])

  // 25 across three layers: 10 at 100, 10 at 130 and 5 of the 170s. Moving average would say 3,333.
  const sold = await issue(erp, ctx, kampala, router, '25', 'sale-1', '2026-07-10')
  expect(values(sold)).toEqual([
    ['-10', -1_000n],
    ['-10', -1_300n],
    ['-5', -850n],
  ])
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '5', value: 850n })
  expect(await balance(erp, ctx, shop.accounts.cogs)).toBe(3_150n)
  expect(await balance(erp, ctx, shop.accounts.inventory)).toBe(850n)
  expect(sold.journalId).not.toBeNull()

  // The rest of the last layer, then nothing.
  const rest = await issue(erp, ctx, kampala, router, '3', 'sale-2', '2026-07-11')
  expect(values(rest)).toEqual([['-3', -510n]])
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '2', value: 340n })
  await expectCode(
    issue(erp, ctx, kampala, router, '3', 'sale-3', '2026-07-12'),
    'INSUFFICIENT_STOCK',
  )
  await issue(erp, ctx, kampala, router, '2', 'sale-4', '2026-07-12')
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '0', value: 0n })
  expect(await balance(erp, ctx, shop.accounts.inventory)).toBe(0n)
  expect(await balance(erp, ctx, shop.accounts.cogs)).toBe(4_000n)

  // A receipt dated earlier is an older layer, whenever it was recorded.
  await receive(erp, ctx, kampala, { itemId: router, quantity: '4', cost: 200n, on: '2026-08-05' })
  await receive(erp, ctx, kampala, { itemId: router, quantity: '4', cost: 150n, on: '2026-08-01' })
  const backdated = await issue(erp, ctx, kampala, router, '6', 'sale-5', '2026-08-10')
  expect(values(backdated)).toEqual([
    ['-4', -600n],
    ['-2', -400n],
  ])
  await expectTrue(erp, ctx, [router])

  // Replaying an issue changes nothing.
  const again = await issue(erp, ctx, kampala, router, '6', 'sale-5', '2026-08-10')
  expect(again.id).toBe(backdated.id)
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '2', value: 400n })
}

/** Lot-tracked stock is costed from its lots, in the order the pick chooses them. */
async function lotLayersFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala } = shop.locations
  const med = await lotItem(erp, ctx, 'MED-F')
  const a = await receive(erp, ctx, kampala, {
    itemId: med,
    quantity: '10',
    cost: 100n,
    on: '2026-07-01',
    lot: 'A',
  })
  const b = await receive(erp, ctx, kampala, {
    itemId: med,
    quantity: '10',
    cost: 300n,
    on: '2026-07-02',
    lot: 'B',
  })
  const sold = await issue(erp, ctx, kampala, med, '14', 'med-sale', '2026-08-01')
  // 10 of A at 100, 4 of B at 300: not the item's average of 200.
  expect(values(sold)).toEqual([
    ['-10', -1_000n],
    ['-4', -1_200n],
  ])
  expect(sold.lines.map((line) => line.lotId)).toEqual([a.lines[0]?.lotId, b.lines[0]?.lotId])
  const lots = await erp.inventory.stockByLot(ctx, { itemId: med, includeEmpty: true })
  expect(lots.map((lot) => [lot.code, lot.quantity, lot.value.amount])).toEqual([
    ['A', '0', 0n],
    ['B', '6', 1_800n],
  ])
  // Naming a lot takes its cost, not the oldest's.
  const named = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-02',
    lines: [{ itemId: med, lots: [{ lotId: b.lines[0]?.lotId ?? '', quantity: '1' }] }],
    idempotencyKey: 'named-b',
  })
  expect(values(named)).toEqual([['-1', -300n]])
  await expectTrue(erp, ctx, [med])
}

/**
 * Odd quantities and costs: a layer keeps the rounding remainder of every
 * partial take, so what was issued and what is left always add up to what was received.
 */
async function remainderFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { cable } = shop.items
  const { kampala } = shop.locations
  const tracked = await lotItem(erp, ctx, 'ROPE')

  // The same odd receipts and prime quantities into an item with hidden layers and one with lots.
  const receipts = [
    ['7.000001', 1_333n, '2026-07-01'],
    ['11.000003', 947n, '2026-07-02'],
    ['0.000013', 99_991n, '2026-07-03'],
  ] as const
  let received = 0n
  for (const [index, [quantity, cost, on]] of receipts.entries()) {
    const move = await receive(erp, ctx, kampala, { itemId: cable, quantity, cost, on })
    await receive(erp, ctx, kampala, { itemId: tracked, quantity, cost, on, lot: `L${index}` })
    received += move.lines[0]?.value.amount ?? 0n
  }
  expect(received).toBeGreaterThan(0n)
  expect(await stock(erp, ctx, cable)).toEqual({ quantity: '18.000017', value: received })

  const sizes = ['3.000007', '2.999999', '5.000011', '1.000003', '0.000001', '0.000019', '2.333333']
  let issued = 0n
  let issuedTracked = 0n
  for (const [index, size] of sizes.entries()) {
    const plain = await issue(erp, ctx, kampala, cable, size, `rope-${index}`, '2026-08-01')
    const lotted = await issue(erp, ctx, kampala, tracked, size, `lot-${index}`, '2026-08-01')
    issued += plain.lines.reduce((sum, line) => sum - line.value.amount, 0n)
    issuedTracked += lotted.lines.reduce((sum, line) => sum - line.value.amount, 0n)
    expect(issuedTracked).toBe(issued)
    const now = await stock(erp, ctx, cable)
    expect(now.value + issued, `after issuing ${size}`).toBe(received)
    await expectTrue(erp, ctx, [cable, tracked])
  }
  // Each lot's value is what it received less what its lines took: nothing drifts out of a layer.
  const moves = await erp.inventory.moves(ctx, { itemId: tracked, limit: 500 })
  for (const lot of await erp.inventory.stockByLot(ctx, { itemId: tracked, includeEmpty: true })) {
    const net = moves
      .flatMap((move) => move.lines)
      .filter((line) => line.lotId === lot.lotId)
      .reduce((sum, line) => sum + line.value.amount, 0n)
    expect(lot.value.amount, `lot ${lot.code}`).toBe(net)
  }

  // Take what is left: every minor unit comes out, and the books close at zero.
  const remaining = (await stock(erp, ctx, cable)).quantity
  const last = await issue(erp, ctx, kampala, cable, remaining, 'rope-last', '2026-08-02')
  await issue(erp, ctx, kampala, tracked, remaining, 'lot-last', '2026-08-02')
  issued += last.lines.reduce((sum, line) => sum - line.value.amount, 0n)
  expect(issued).toBe(received)
  expect(await stock(erp, ctx, cable)).toEqual({ quantity: '0', value: 0n })
  expect(await stock(erp, ctx, tracked)).toEqual({ quantity: '0', value: 0n })
  expect(await balance(erp, ctx, shop.accounts.inventory)).toBe(0n)
  await expectTrue(erp, ctx, [cable, tracked])
}

/** A reversal puts stock back into the layers it left, so the next issue costs what the first did. */
async function reversalFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { router } = shop.items
  const { kampala } = shop.locations
  const med = await lotItem(erp, ctx, 'MED-R')
  for (const itemId of [router, med]) {
    const lot = itemId === med ? { lot: 'M1' } : {}
    await receive(erp, ctx, kampala, {
      itemId,
      quantity: '10',
      cost: 100n,
      on: '2026-07-01',
      ...lot,
    })
    await receive(erp, ctx, kampala, {
      itemId,
      quantity: '10',
      cost: 130n,
      on: '2026-07-02',
      ...(itemId === med ? { lot: 'M2' } : {}),
    })
  }
  for (const itemId of [router, med]) {
    const before = await stock(erp, ctx, itemId)
    const sold = await issue(erp, ctx, kampala, itemId, '15', `sale-${itemId}`, '2026-08-01')
    expect(values(sold)).toEqual([
      ['-10', -1_000n],
      ['-5', -650n],
    ])
    const undone = await erp.inventory.reverse(ctx, sold.id, {
      reason: 'Customer returned the lot',
      occurredOn: '2026-08-02',
    })
    expect(undone.lines.map((line) => line.lotId)).toEqual(sold.lines.map((line) => line.lotId))
    expect(values(undone)).toEqual([
      ['10', 1_000n],
      ['5', 650n],
    ])
    expect(await stock(erp, ctx, itemId)).toEqual(before)
    // Back where it was: the same layers go first and cost the same.
    const again = await issue(erp, ctx, kampala, itemId, '15', `sale-again-${itemId}`, '2026-08-03')
    expect(values(again)).toEqual(values(sold))
    expect(again.lines.map((line) => line.lotId)).toEqual(sold.lines.map((line) => line.lotId))
    await expectTrue(erp, ctx, [router, med])
  }

  // A receipt whose layer is still whole can be reversed.
  const base = await stock(erp, ctx, router)
  const grn = await receive(erp, ctx, kampala, {
    itemId: router,
    quantity: '4',
    cost: 500n,
    on: '2026-08-04',
  })
  const undone = await erp.inventory.reverse(ctx, grn.id, {
    reason: 'Wrong delivery',
    occurredOn: '2026-08-05',
  })
  expect(values(undone)).toEqual([['-4', -2_000n]])
  expect(await stock(erp, ctx, router)).toEqual(base)

  // One whose layer was partly sold cannot: the stock is gone, so there is nothing to take back.
  const late = await receive(erp, ctx, kampala, {
    itemId: router,
    quantity: '3',
    cost: 700n,
    on: '2026-08-06',
  })
  // Five of the older layer and one of the late one.
  const sale = await issue(erp, ctx, kampala, router, '6', 'sold-into-late', '2026-08-06')
  expect(values(sale)).toEqual([
    ['-5', -650n],
    ['-1', -700n],
  ])
  await expectCode(
    erp.inventory.reverse(ctx, late.id, { reason: 'Wrong delivery' }),
    'INSUFFICIENT_STOCK',
  )
  await erp.inventory.reverse(ctx, sale.id, { reason: 'Undo the sale', occurredOn: '2026-08-06' })
  expect(await stock(erp, ctx, router)).toEqual({
    quantity: String(Number(base.quantity) + 3),
    value: base.value + 2_100n,
  })

  // An invoice voided under FIFO puts its stock back into the layers it took.
  const invoice = await erp.documents.issueInvoice(ctx, {
    partyId: shop.customer,
    currency: 'UGX',
    occurredOn: '2026-08-06',
    idempotencyKey: 'inv-fifo',
    lines: [
      {
        description: 'Router',
        itemId: router,
        quantity: '6',
        unitPrice: ugx(450_000n),
        taxCode: 'VAT18',
      },
    ],
  })
  const [moved] = await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: invoice.id })
  expect(values(moved ?? { lines: [] })).toEqual([
    ['-5', -650n],
    ['-1', -700n],
  ])
  const afterInvoice = await stock(erp, ctx, router)
  await erp.documents.void(ctx, invoice.id, 'Cancelled', '2026-08-07')
  expect((await stock(erp, ctx, router)).value).toBe(afterInvoice.value + 1_350n)
  await expectTrue(erp, ctx, [router, med])
}

/** Counts take the oldest layers when stock is short, and add a layer at the average when it is found. */
async function countFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { router } = shop.items
  const { kampala } = shop.locations
  await receive(erp, ctx, kampala, { itemId: router, quantity: '10', cost: 100n, on: '2026-07-01' })
  await receive(erp, ctx, kampala, { itemId: router, quantity: '10', cost: 130n, on: '2026-07-02' })

  const short = await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-31',
    lines: [{ itemId: router, counted: '15' }],
    idempotencyKey: 'count-short',
  })
  // Five missing, from the oldest layer: 5 at 100, not 5 at the average of 115.
  expect(values(short)).toEqual([['-5', -500n]])
  expect(await balance(erp, ctx, shop.accounts.adjust)).toBe(500n)
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '15', value: 1_800n })

  // Found stock is a new layer at the item's average: 1,800 × 10 / 15.
  const found = await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-01',
    lines: [{ itemId: router, counted: '25' }],
    idempotencyKey: 'count-found',
  })
  expect(values(found)).toEqual([['10', 1_200n]])
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '25', value: 3_000n })
  const drain = await issue(erp, ctx, kampala, router, '16', 'drain', '2026-08-02')
  // 5 left of the first layer (500), 10 of the second (1,300), then 1 of the found layer (120).
  expect(values(drain)).toEqual([
    ['-5', -500n],
    ['-10', -1_300n],
    ['-1', -120n],
  ])

  // A count of an item with none on hand needs a cost, as before; it becomes the layer's cost.
  await issue(erp, ctx, kampala, router, '9', 'drain-2', '2026-08-03')
  await expectCode(
    erp.inventory.count(ctx, {
      locationId: kampala,
      lines: [{ itemId: router, counted: '2' }],
      idempotencyKey: 'count-no-cost',
    }),
    'INVALID_INPUT',
  )
  const costed = await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-04',
    lines: [{ itemId: router, counted: '2', unitCost: ugx(210n) }],
    idempotencyKey: 'count-costed',
  })
  expect(values(costed)).toEqual([['2', 420n]])

  // Counting a lot-tracked item counts per lot.
  const med = await lotItem(erp, ctx, 'MED-C')
  await receive(erp, ctx, kampala, {
    itemId: med,
    quantity: '10',
    cost: 100n,
    on: '2026-07-01',
    lot: 'A',
  })
  await receive(erp, ctx, kampala, {
    itemId: med,
    quantity: '10',
    cost: 300n,
    on: '2026-07-02',
    lot: 'B',
  })
  const lotted = await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-05',
    lines: [
      { itemId: med, counted: '8', lot: 'A' },
      { itemId: med, counted: '10', lot: 'B' },
    ],
    idempotencyKey: 'count-lots',
  })
  // Two missing from lot A cost lot A's 100 each.
  expect(values(lotted)).toEqual([['-2', -200n]])
  await expectTrue(erp, ctx, [router, med])
}

/** Stock moved between locations keeps its layers and their cost. */
async function transferFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { router } = shop.items
  const { kampala, jinja } = shop.locations
  await receive(erp, ctx, kampala, { itemId: router, quantity: '10', cost: 100n, on: '2026-07-01' })
  await receive(erp, ctx, kampala, { itemId: router, quantity: '10', cost: 130n, on: '2026-07-02' })
  const moved = await erp.inventory.transfer(ctx, {
    fromLocationId: kampala,
    toLocationId: jinja,
    occurredOn: '2026-07-05',
    lines: [{ itemId: router, quantity: '12' }],
    idempotencyKey: 'to-jinja',
  })
  expect(moved.journalId).toBeNull()
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '20', value: 2_300n })
  // At Jinja: 10 of the 100s and 2 of the 130s, so 11 cost 1,000 + 130.
  const sold = await issue(erp, ctx, jinja, router, '11', 'jinja-sale', '2026-07-06')
  expect(values(sold)).toEqual([
    ['-10', -1_000n],
    ['-1', -130n],
  ])
  // At Kampala only the 130s are left, 8 of them.
  const rest = await issue(erp, ctx, kampala, router, '8', 'kla-sale', '2026-07-06')
  expect(values(rest)).toEqual([['-8', -1_040n]])
  expect(await stock(erp, ctx, router)).toEqual({ quantity: '1', value: 130n })

  const back = await erp.inventory
    .reverse(ctx, moved.id, { reason: 'Sent by mistake' })
    .catch((error: unknown) => error)
  // Jinja no longer holds what was sent, so it cannot all go back.
  expect(back).toMatchObject({ code: 'INSUFFICIENT_STOCK' })
  await expectTrue(erp, ctx, [router])
}

/** A lot never holds less than nothing, and an empty one holds exactly nothing. */
async function lotValueFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala } = shop.locations
  const lotsOf = async (itemId: string) =>
    Object.fromEntries(
      (await erp.inventory.stockByLot(ctx, { itemId, includeEmpty: true })).map((lot) => [
        lot.code,
        [lot.quantity, lot.value.amount],
      ]),
    )

  // A cheap lot sold at the item's average: it cannot give up more than it holds, so the rest comes off the other lot.
  const dear = await lotItem(erp, ctx, 'AVG-1')
  const cheap = await receive(erp, ctx, kampala, {
    itemId: dear,
    quantity: '10',
    cost: 10n,
    on: '2026-07-01',
    lot: 'A',
  })
  await receive(erp, ctx, kampala, {
    itemId: dear,
    quantity: '10',
    cost: 30n,
    on: '2026-07-02',
    lot: 'B',
  })
  const named = (lotId: string | null | undefined, quantity: string, key: string) =>
    erp.inventory.issue(ctx, {
      locationId: kampala,
      occurredOn: '2026-08-01',
      lines: [{ itemId: dear, lots: [{ lotId: lotId ?? '', quantity }] }],
      idempotencyKey: key,
    })
  const first = await named(cheap.lines[0]?.lotId, '8', 'avg-1')
  // The journal is what it always was: 8 at the average of 20.
  expect(values(first)).toEqual([['-8', -160n]])
  expect(await balance(erp, ctx, shop.accounts.cogs)).toBe(160n)
  expect(await lotsOf(dear)).toEqual({ A: ['2', 0n], B: ['10', 240n] })
  await expectTrue(erp, ctx, [dear])
  // The last of lot A leaves with no value of its own, so lot B carries what is left.
  await named(cheap.lines[0]?.lotId, '2', 'avg-2')
  expect(await lotsOf(dear)).toEqual({ A: ['0', 0n], B: ['10', 200n] })
  expect(await stock(erp, ctx, dear)).toEqual({ quantity: '10', value: 200n })
  await expectTrue(erp, ctx, [dear])

  // A dear lot emptied at the average: what it held beyond its share goes to the other lot.
  const item = await lotItem(erp, ctx, 'AVG-2')
  const high = await receive(erp, ctx, kampala, {
    itemId: item,
    quantity: '10',
    cost: 30n,
    on: '2026-07-01',
    lot: 'A',
  })
  await receive(erp, ctx, kampala, {
    itemId: item,
    quantity: '10',
    cost: 10n,
    on: '2026-07-02',
    lot: 'B',
  })
  const out = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-01',
    lines: [{ itemId: item, lots: [{ lotId: high.lines[0]?.lotId ?? '', quantity: '10' }] }],
    idempotencyKey: 'avg-3',
  })
  expect(values(out)).toEqual([['-10', -200n]])
  expect(await lotsOf(item)).toEqual({ A: ['0', 0n], B: ['10', 200n] })
  await expectTrue(erp, ctx, [item])
  // Undoing it gives each lot back what it gave up.
  await erp.inventory.reverse(ctx, out.id, { reason: 'Wrong lot', occurredOn: '2026-08-02' })
  expect(await lotsOf(item)).toEqual({ A: ['10', 300n], B: ['10', 100n] })
  expect(await stock(erp, ctx, item)).toEqual({ quantity: '20', value: 400n })
  await expectTrue(erp, ctx, [item])

  // Everything out: no lot keeps a remainder.
  await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-03',
    lines: [{ itemId: item, quantity: '20' }],
    idempotencyKey: 'avg-4',
  })
  expect(await lotsOf(item)).toEqual({ A: ['0', 0n], B: ['0', 0n] })
  expect(await stock(erp, ctx, item)).toEqual({ quantity: '0', value: 0n })
  await expectTrue(erp, ctx, [item, dear])
}

/** A seeded random walk over every kind of move, checking the books after each step. */
async function randomWalk(erp: InventoryErp, ctx: Ctx, shop: Shop, seed: number, steps: number) {
  let state = seed
  const random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T
  const { kampala, jinja } = shop.locations
  const plain = shop.items.router
  const lotted = await lotItem(erp, ctx, 'RND')
  const codes = ['L1', 'L2', 'L3']
  const accepted = new Set(['INSUFFICIENT_STOCK', 'CONFLICT', 'INVALID_INPUT'])
  const moves: string[] = []
  let done = 0
  for (let step = 0; step < steps; step += 1) {
    const itemId = pick([plain, lotted])
    const location = pick([kampala, jinja])
    const quantity = pick(['1', '2', '3', '0.5', '7', '0.333333', '13', '5.000011'])
    const on = pick(['2026-07-15', '2026-08-25', '2026-09-01'])
    const key = `rnd-${seed}-${step}`
    const lot = itemId === lotted ? { lot: pick(codes) } : {}
    const kind = pick(['receive', 'receive', 'issue', 'issue', 'transfer', 'count', 'reverse'])
    try {
      let move: { id: string } | undefined
      if (kind === 'receive') {
        move = await erp.inventory.receive(ctx, {
          locationId: location,
          occurredOn: on,
          lines: [
            { itemId, quantity, unitCost: ugx(BigInt(100 + Math.floor(random() * 900))), ...lot },
          ],
          idempotencyKey: key,
        })
      } else if (kind === 'issue') {
        move = await issue(erp, ctx, location, itemId, quantity, key, on)
      } else if (kind === 'transfer') {
        move = await erp.inventory.transfer(ctx, {
          fromLocationId: location,
          toLocationId: location === kampala ? jinja : kampala,
          occurredOn: on,
          lines: [{ itemId, quantity }],
          idempotencyKey: key,
        })
      } else if (kind === 'count') {
        move = await erp.inventory.count(ctx, {
          locationId: location,
          occurredOn: on,
          lines: [
            {
              itemId,
              counted: pick(['0', '1', '4.5', '9']),
              unitCost: ugx(500n),
              ...lot,
            },
          ],
          idempotencyKey: key,
        })
      } else if (moves.length > 0) {
        move = await erp.inventory.reverse(ctx, pick(moves), {
          reason: 'random walk',
          occurredOn: '2026-09-25',
          idempotencyKey: key,
        })
      }
      if (move !== undefined && kind !== 'reverse') moves.push(move.id)
      if (move !== undefined) done += 1
    } catch (error) {
      const code = (error as { code?: string }).code ?? ''
      if (!accepted.has(code)) throw error
    }
    await expectTrue(erp, ctx, [plain, lotted])
  }
  expect(done).toBeGreaterThan(steps / 4)
}

/** A bill receives lot-tracked stock when its lines carry the lot and expiry. */
async function billFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala } = shop.locations
  const pharmacy = async (code: string, tracking: 'lot' | 'lot_expiry') => {
    const item = await erp.catalog.create(ctx, {
      code,
      name: `Pharmacy ${code}`,
      unit: 'box',
      unitPrice: ugx(8_000n),
      taxCode: 'VAT18',
    })
    await erp.inventory.track(ctx, item.id)
    await erp.inventory.setTracking(ctx, { itemId: item.id, tracking })
    return item.id
  }
  const amoxicillin = await pharmacy('AMOX-500', 'lot_expiry')
  const gauze = await pharmacy('GAUZE', 'lot')
  const bill = (key: string, line: Record<string, unknown>, itemId = amoxicillin) =>
    erp.documents.issue(ctx, 'bill', {
      partyId: shop.supplier,
      currency: 'UGX',
      occurredOn: '2026-08-10',
      idempotencyKey: key,
      lines: [
        {
          description: 'Stock',
          itemId,
          quantity: '20',
          unitPrice: ugx(5_000n),
          taxCode: 'VAT18',
          ...line,
        },
      ],
    })

  // Without a lot the bill is refused, and the fix says what to add.
  const missing = await bill('bill-no-lot', {}).catch((error: unknown) => error)
  expect(missing).toMatchObject({ code: 'LOT_REQUIRED' })
  expect((missing as { fix: string }).fix).toMatch(/lot code/)
  expect((missing as { fix: string }).fix).toMatch(/expiresOn/)
  const missingGauze = await bill('bill-no-lot-gauze', {}, gauze).catch((error: unknown) => error)
  expect(missingGauze).toMatchObject({ code: 'LOT_REQUIRED' })
  expect((missingGauze as { fix: string }).fix).toMatch(/lot code/)
  expect((missingGauze as { fix: string }).fix).not.toMatch(/expiresOn/)
  // A lot_expiry item needs an expiry, and a lot item refuses one.
  await expectCode(bill('bill-no-expiry', { lot: 'AX-1' }), 'EXPIRY_REQUIRED')
  await expectCode(
    bill('bill-expiry-on-lot', { lot: 'G-1', expiresOn: '2027-01-01' }, gauze),
    'INVALID_INPUT',
  )
  // A bill that failed left nothing behind.
  expect(await erp.inventory.moves(ctx, {})).toEqual([])

  const posted = await bill('bill-ok', { lot: 'AX-1', expiresOn: '2027-03-31' })
  expect(posted.status).toBe('posted')
  expect(posted.lines[0]).toMatchObject({ lot: 'AX-1', expiresOn: '2027-03-31' })
  const [received] = await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: posted.id })
  expect(received?.kind).toBe('receipt')
  expect(values(received ?? { lines: [] })).toEqual([['20', 100_000n]])
  expect(await erp.inventory.stockByLot(ctx, { itemId: amoxicillin })).toMatchObject([
    { code: 'AX-1', expiresOn: '2027-03-31', locationId: kampala, quantity: '20' },
  ])
  // The same lot on a later bill adds to it; another expiry for it is refused.
  await bill('bill-more', { lot: 'AX-1', expiresOn: '2027-03-31', quantity: '5' })
  await expectCode(
    bill('bill-other-expiry', { lot: 'AX-1', expiresOn: '2027-04-30' }),
    'LOT_EXPIRY_MISMATCH',
  )
  expect(
    (await erp.inventory.stockByLot(ctx, { itemId: amoxicillin })).map((lot) => lot.quantity),
  ).toEqual(['25'])
  await bill('bill-gauze', { lot: 'G-1' }, gauze)
  expect(await erp.inventory.stockByLot(ctx, { itemId: gauze })).toMatchObject([{ code: 'G-1' }])

  // Voiding the bill takes the stock back out of its lot.
  await erp.documents.void(ctx, posted.id, 'Wrong supplier', '2026-08-11')
  expect(
    (await erp.inventory.stockByLot(ctx, { itemId: amoxicillin })).map((lot) => lot.quantity),
  ).toEqual(['5'])

  // A lot named on a line for an item without lots, or on an invoice, is refused.
  await expectCode(bill('bill-plain-lot', { lot: 'X' }, shop.items.router), 'INVALID_INPUT')
  await expectCode(
    erp.documents.issueInvoice(ctx, {
      partyId: shop.customer,
      currency: 'UGX',
      occurredOn: '2026-08-12',
      idempotencyKey: 'inv-with-lot',
      lines: [
        {
          description: 'Stock',
          itemId: amoxicillin,
          quantity: '1',
          unitPrice: ugx(8_000n),
          lot: 'AX-1',
        },
      ],
    }),
    'INVALID_INPUT',
  )
  await expectCode(bill('bill-expiry-only', { expiresOn: '2027-01-01' }), 'INVALID_INPUT')
  await expectTrue(erp, ctx, [amoxicillin, gauze])
}

const flows: readonly [string, Work, ('moving_average' | 'fifo')?][] = [
  ['setting', settingFlow],
  ['locked from default', settingLockedFromDefault],
  ['layers', layersFlow, 'fifo'],
  ['lot layers', lotLayersFlow, 'fifo'],
  ['remainders', remainderFlow, 'fifo'],
  ['reversals', reversalFlow, 'fifo'],
  ['counts', countFlow, 'fifo'],
  ['transfers', transferFlow, 'fifo'],
  ['lot values (moving average)', lotValueFlow],
  ['bills with lots (moving average)', billFlow],
  ['bills with lots (fifo)', billFlow, 'fifo'],
]

/** Keep the first transaction open while its competitor tries to run. */
function barrier() {
  let release = () => {}
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

async function concurrentCosting(db: TestDatabase, settingFirst: boolean) {
  try {
    const { erp, ctx, shop } = await boot(db)
    const move = (bound: InventoryErp) =>
      receive(bound, ctx, shop.locations.kampala, {
        itemId: shop.items.router,
        quantity: '1',
        cost: 10_000n,
        on: TODAY,
        key: 'first-stock',
      })
    const change = (bound: InventoryErp) => bound.settings.set(ctx, 'inventory.costing', 'fifo')
    const leaderDone = barrier()
    const releaseLeader = barrier()
    const followerStarted = barrier()
    const leader = db.inTransaction(async (tx) => {
      try {
        if (settingFirst) await change(erp.withTx(tx))
        else await move(erp.withTx(tx))
        leaderDone.release()
        await releaseLeader.wait
      } finally {
        leaderDone.release()
      }
    })
    await leaderDone.wait
    const follower = db.inTransaction((tx) => {
      followerStarted.release()
      return settingFirst ? move(erp.withTx(tx)).then(() => {}) : change(erp.withTx(tx))
    })
    const finishedEarly = follower.then(
      () => true,
      () => true,
    )
    try {
      await followerStarted.wait
      expect(
        await Promise.race([
          finishedEarly,
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
        ]),
      ).toBe(false)
    } finally {
      releaseLeader.release()
      await leader
      await finishedEarly
    }

    if (settingFirst) {
      await follower
      await receive(erp, ctx, shop.locations.kampala, {
        itemId: shop.items.router,
        quantity: '1',
        cost: 20_000n,
        on: TODAY,
        key: 'second-stock',
      })
      const sold = await issue(
        erp,
        ctx,
        shop.locations.kampala,
        shop.items.router,
        '1',
        'first-sale',
        TODAY,
      )
      expect(sold.lines[0]?.value.amount).toBe(-10_000n)
    } else {
      await expect(follower).rejects.toMatchObject({ code: 'COSTING_LOCKED' })
      expect(await erp.settings.get(ctx, 'inventory.costing')).toBeNull()
    }
  } finally {
    await db.close()
  }
}

function run(open: () => Promise<TestDatabase> | TestDatabase, limit: number, walks: number) {
  for (const settingFirst of [true, false]) {
    it(
      settingFirst
        ? 'uses FIFO when the setting commits first'
        : 'refuses a change when the first move commits',
      async () => {
        await concurrentCosting(await open(), settingFirst)
      },
      limit,
    )
  }
  it(
    'runs every costing flow',
    async () => {
      for (const [, work, costing] of flows) await suite(await open(), work, costing)
    },
    limit,
  )
  it(
    'keeps lot values true through a random walk, on moving average',
    async () => {
      await suite(await open(), (erp, ctx, shop) => randomWalk(erp, ctx, shop, 11, walks))
    },
    limit,
  )
  it(
    'keeps layers true through a random walk, on fifo',
    async () => {
      await suite(await open(), (erp, ctx, shop) => randomWalk(erp, ctx, shop, 29, walks), 'fifo')
    },
    limit,
  )
}

describe('costing on sqlite', () => {
  for (const [name, work, costing] of flows) {
    it(`flows: ${name}`, async () => {
      await suite(openSqlite(), work, costing)
    }, 60_000)
  }
  it('keeps lot values true through random walks, on moving average', async () => {
    for (const seed of [11, 12, 13]) {
      await suite(openSqlite(), (erp, ctx, shop) => randomWalk(erp, ctx, shop, seed, 60))
    }
  }, 120_000)
  it('keeps layers true through random walks, on fifo', async () => {
    for (const seed of [29, 30, 31]) {
      await suite(openSqlite(), (erp, ctx, shop) => randomWalk(erp, ctx, shop, seed, 60), 'fifo')
    }
  }, 120_000)
})

describe.skipIf(engineUrls.postgres === undefined)('costing on postgres', () => {
  run(
    () => {
      if (engineUrls.postgres === undefined) throw new Error('no postgres')
      return openPostgres(engineUrls.postgres)
    },
    300_000,
    40,
  )
})

describe.skipIf(engineUrls.mysql === undefined)('costing on mysql', () => {
  run(
    () => {
      if (engineUrls.mysql === undefined) throw new Error('no mysql')
      return openMysql(engineUrls.mysql)
    },
    300_000,
    40,
  )
})
