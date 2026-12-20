import { type Ctx, FixedClock, Money } from '@pimacore/core'
import { createOutboxRelay } from '@pimacore/storage'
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
const TODAY = '2026-09-01'

async function expectCode(work: Promise<unknown>, code: string): Promise<void> {
  await expect(work).rejects.toMatchObject({ code })
}

interface Scene {
  readonly db: TestDatabase
  readonly erp: InventoryErp
  readonly ctx: Ctx
  readonly shop: Shop
  readonly router: string
  readonly kampala: string
}

async function boot(db: TestDatabase, costing?: 'fifo'): Promise<Scene> {
  const erp = await bootErp({
    db,
    modules: buildInventoryModules(),
    clock: new FixedClock(`${TODAY}T08:00:00Z`),
  })
  const ctx = storeCtx()
  const shop = await setUpShop(erp, ctx)
  if (costing !== undefined) await erp.settings.set(ctx, 'inventory.costing', costing)
  return { db, erp, ctx, shop, router: shop.items.router, kampala: shop.locations.kampala }
}

const receive = (
  scene: Scene,
  key: string,
  quantity: string,
  cost: bigint,
  extra: { itemId?: string; lot?: string; expiresOn?: string; locationId?: string } = {},
) =>
  scene.erp.inventory.receive(scene.ctx, {
    locationId: extra.locationId ?? scene.kampala,
    lines: [
      {
        itemId: extra.itemId ?? scene.router,
        quantity,
        unitCost: ugx(cost),
        ...(extra.lot === undefined ? {} : { lot: extra.lot }),
        ...(extra.expiresOn === undefined ? {} : { expiresOn: extra.expiresOn }),
      },
    ],
    idempotencyKey: key,
  })

const sell = (scene: Scene, key: string, quantity: string, itemId = scene.router, pick?: 'fefo') =>
  scene.erp.inventory.issue(scene.ctx, {
    locationId: scene.kampala,
    lines: [{ itemId, quantity, ...(pick === undefined ? {} : { pick }) }],
    shortfall: 'record',
    idempotencyKey: key,
  })

async function balance(scene: Scene, accountId: string): Promise<bigint> {
  return BigInt(
    (await scene.erp.ledger.balanceAsOf(scene.ctx, accountId, '2026-12-31', 'UGX')).amount,
  )
}

async function expectJournalBalanced(scene: Scene, journalId: string | null): Promise<bigint[]> {
  if (journalId === null) throw new Error('the move posted no journal')
  const lines = await scene.erp.ledger.getJournalLines(scene.ctx, journalId)
  expect(lines.reduce((sum, line) => sum + line.amount.amount, 0n)).toBe(0n)
  return lines.map((line) => line.amount.amount)
}

const shortfalls = (scene: Scene, status?: 'open' | 'settled' | 'written_off' | 'reversed') =>
  scene.erp.inventory.shortfalls.list(scene.ctx, status === undefined ? {} : { status })

async function level(scene: Scene, itemId = scene.router): Promise<string> {
  const [row] = await scene.erp.inventory.levels(scene.ctx, {
    itemId,
    locationId: scene.kampala,
  })
  return row?.quantity ?? '0'
}

/** Every number the books hold, to compare before a move and after its reversal. */
async function books(scene: Scene) {
  const accounts = Object.entries(scene.shop.accounts).sort(([a], [b]) => a.localeCompare(b))
  const stock = await scene.erp.inventory.items(scene.ctx)
  const lots = await scene.erp.inventory.stockByLot(scene.ctx)
  return {
    ledger: await Promise.all(
      accounts.map(async ([name, id]) => [name, await balance(scene, id)] as const),
    ),
    items: stock.map((item) => `${item.itemId}=${item.quantity}/${item.value.amount}`),
    levels: (await scene.erp.inventory.levels(scene.ctx)).map(
      (row) => `${row.itemId}@${row.locationId}=${row.quantity}`,
    ),
    lots: lots.map(
      (lot) => `${lot.itemId}/${lot.code}@${lot.locationId}=${lot.quantity}/${lot.value.amount}`,
    ),
    shortfalls: (await shortfalls(scene, 'open')).map(
      (row) =>
        `${row.id}:${row.quantity}/${row.openValue.amount}/${row.settledValue.amount}/${row.settlements.length}`,
    ),
  }
}

async function expectSound(scene: Scene) {
  expect((await scene.erp.inventory.verify(scene.ctx)).issues).toEqual([])
}

// ---- scenarios -----------------------------------------------------------------

async function rejectIsTheDefault(scene: Scene) {
  const { erp, ctx, router, kampala } = scene
  await receive(scene, 'open', '3', 300_000n)
  const before = await books(scene)
  const movesBefore = (await erp.inventory.moves(ctx)).length
  for (const shortfall of [undefined, 'reject' as const]) {
    const refused = erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: router, quantity: '5' }],
      ...(shortfall === undefined ? {} : { shortfall }),
      idempotencyKey: `too-many-${shortfall ?? 'default'}`,
    })
    await expectCode(refused, 'INSUFFICIENT_STOCK')
    await expect(refused).rejects.toMatchObject({
      message: `Location ${kampala} holds 3 of item ${router}; 5 is needed.`,
      details: { itemId: router, locationId: kampala, wanted: '5', available: '3' },
    })
  }
  await expectCode(
    erp.inventory.transfer(ctx, {
      fromLocationId: kampala,
      toLocationId: scene.shop.locations.jinja,
      lines: [{ itemId: router, quantity: '5' }],
      idempotencyKey: 'transfer-too-many',
    }),
    'INSUFFICIENT_STOCK',
  )
  expect(await books(scene)).toEqual(before)
  expect((await erp.inventory.moves(ctx)).length).toBe(movesBefore)
  expect(await shortfalls(scene)).toEqual([])
}

async function twoSalesOfTheLastUnit(scene: Scene) {
  const { erp, ctx, router, shop } = scene
  await receive(scene, 'open', '1', 300_000n)
  const first = await sell(scene, 'till-1', '1')
  expect(first.lines).toHaveLength(1)
  expect(await shortfalls(scene)).toEqual([])
  const second = await sell(scene, 'till-2', '1')
  // Nothing was taken, so the move has no stock line; the sale is a shortfall.
  expect(second.lines).toEqual([])
  expect(await level(scene)).toBe('0')
  const [item] = await erp.inventory.items(ctx, [router])
  expect(item).toMatchObject({ quantity: '0' })
  expect(item?.value.amount).toBe(0n)
  const [short] = await shortfalls(scene)
  expect(short).toMatchObject({
    itemId: router,
    locationId: scene.kampala,
    quantity: '1',
    originalQuantity: '1',
    status: 'open',
    reason: 'none_left',
    unvalued: false,
    moveId: second.id,
    settlements: [],
  })
  expect(short?.estimatedValue.amount).toBe(300_000n)
  expect(short?.openValue.amount).toBe(300_000n)
  // Cost of sale 300,000 against the clearing liability; the journal balances.
  expect((await expectJournalBalanced(scene, second.journalId)).sort()).toEqual([
    -300_000n,
    300_000n,
  ])
  expect(await balance(scene, shop.accounts.clearing)).toBe(-300_000n)
  expect(await balance(scene, shop.accounts.cogs)).toBe(600_000n)
  expect(await balance(scene, shop.accounts.inventory)).toBe(0n)
  await expectSound(scene)
}

async function biggerThanStock(scene: Scene) {
  const { erp, ctx, router, shop } = scene
  await receive(scene, 'r1', '3', 300_000n)
  await receive(scene, 'r2', '2', 330_000n)
  const move = await sell(scene, 'big', '8')
  const taken = move.lines.reduce((sum, line) => sum + line.value.amount, 0n)
  const [short] = await shortfalls(scene)
  expect(short).toMatchObject({ quantity: '3', reason: 'none_left' })
  expect(await level(scene)).toBe('0')
  const [item] = await erp.inventory.items(ctx, [router])
  expect(item?.value.amount).toBe(0n)
  // The stock that was there leaves at its cost; the rest is valued at the item's current cost.
  expect(taken).toBe(-1_560_000n)
  const clearing = await balance(scene, shop.accounts.clearing)
  expect(-clearing).toBe(short?.openValue.amount)
  await expectJournalBalanced(scene, move.journalId)
  return { estimate: short?.estimatedValue.amount ?? 0n }
}

async function receiptSettlesOldestFirst(scene: Scene) {
  const { shop } = scene
  await receive(scene, 'open', '1', 300_000n)
  await sell(scene, 'sale-0', '1')
  const a = await sell(scene, 'sale-a', '2')
  const b = await sell(scene, 'sale-b', '3')
  expect((await shortfalls(scene, 'open')).map((row) => [row.moveId, row.quantity])).toEqual([
    [a.id, '2'],
    [b.id, '3'],
  ])
  expect(await balance(scene, shop.accounts.clearing)).toBe(-1_500_000n)

  // 4 arrive at 360,000: A (2) is settled, B (3) is settled by 2 and keeps 1 open. Nothing is stocked.
  const grn = await receive(scene, 'grn-1', '4', 360_000n)
  expect(grn.lines).toEqual([])
  const [settledA, openB] = await shortfalls(scene)
  expect(settledA).toMatchObject({ status: 'settled', quantity: '0' })
  expect(settledA?.settledValue.amount).toBe(720_000n)
  expect(settledA?.settlements).toMatchObject([{ moveId: grn.id, quantity: '2', lotId: null }])
  expect(openB).toMatchObject({ status: 'open', quantity: '1' })
  expect(openB?.openValue.amount).toBe(300_000n)
  expect(openB?.settledValue.amount).toBe(720_000n)
  expect(await level(scene)).toBe('0')
  const lines = await expectJournalBalanced(scene, grn.journalId)
  // Purchases credited with all 1,440,000; clearing debited with the estimates of what was settled
  // (600,000 + 600,000); cost of sale takes the difference.
  expect(lines.sort((x, y) => Number(x - y))).toEqual([-1_440_000n, 240_000n, 1_200_000n])
  expect(await balance(scene, shop.accounts.clearing)).toBe(-300_000n)
  expect(await balance(scene, shop.accounts.purchases)).toBe(-300_000n - 1_440_000n)

  // 6 more: B's last unit settles, and 5 are stocked.
  const grn2 = await receive(scene, 'grn-2', '6', 360_000n)
  expect(grn2.lines).toMatchObject([{ quantity: '5' }])
  expect(grn2.lines[0]?.value.amount).toBe(1_800_000n)
  const done = await shortfalls(scene, 'settled')
  expect(done).toHaveLength(2)
  expect(done[1]?.settlements.map((entry) => entry.quantity)).toEqual(['2', '1'])
  expect(await level(scene)).toBe('5')
  expect(await balance(scene, shop.accounts.clearing)).toBe(0n)
  // Six sold, one of them at 300,000 and five at 360,000: 2,100,000 of cost of sale.
  expect(await balance(scene, shop.accounts.cogs)).toBe(2_100_000n)
  expect(await balance(scene, shop.accounts.inventory)).toBe(1_800_000n)
  await expectSound(scene)
}

async function lotsAndExpiry(scene: Scene) {
  const { erp, ctx, shop } = scene
  const item = await erp.catalog.create(ctx, {
    code: 'MED-1',
    name: 'Amoxicillin 500mg',
    unit: 'unit',
    unitPrice: ugx(5_000n),
  })
  await erp.inventory.track(ctx, item.id)
  await erp.inventory.setTracking(ctx, { itemId: item.id, tracking: 'lot_expiry' })
  const medicine = item.id
  await receive(scene, 'old', '4', 1_000n, {
    itemId: medicine,
    lot: 'OLD',
    expiresOn: '2026-08-01',
  })
  await receive(scene, 'soon', '3', 1_200n, {
    itemId: medicine,
    lot: 'SOON',
    expiresOn: '2026-09-10',
  })
  await receive(scene, 'late', '2', 1_500n, {
    itemId: medicine,
    lot: 'LATE',
    expiresOn: '2026-12-01',
  })
  // FEFO takes the in-date lots, earliest first, then the shortfall. The expired lot is not sold.
  const move = await sell(scene, 'sale', '7', medicine)
  expect(move.lines.map((line) => line.quantity)).toEqual(['-3', '-2'])
  const [short] = await shortfalls(scene)
  expect(short).toMatchObject({ quantity: '2', reason: 'expired_only' })
  const stock = await erp.inventory.stockByLot(ctx, { itemId: medicine })
  expect(Object.fromEntries(stock.map((lot) => [lot.code, lot.quantity]))).toEqual({ OLD: '4' })
  // Another sale with only expired stock left is a shortfall of its whole quantity.
  await sell(scene, 'sale-2', '1', medicine)
  expect((await shortfalls(scene, 'open')).map((row) => [row.quantity, row.reason])).toEqual([
    ['2', 'expired_only'],
    ['1', 'expired_only'],
  ])
  // A lot receipt settles them, oldest first, and records the lot.
  const grn = await receive(scene, 'fresh', '5', 1_100n, {
    itemId: medicine,
    lot: 'FRESH',
    expiresOn: '2027-03-01',
  })
  const lot = (await erp.inventory.stockByLot(ctx, { itemId: medicine })).find(
    (entry) => entry.code === 'FRESH',
  )
  expect(lot).toMatchObject({ quantity: '2' })
  expect(lot?.value.amount).toBe(2_200n)
  expect(grn.lines).toMatchObject([{ quantity: '2', lotId: lot?.lotId }])
  const settled = await shortfalls(scene, 'settled')
  expect(settled.map((row) => row.settlements.map((entry) => entry.lotId))).toEqual([
    [lot?.lotId],
    [lot?.lotId],
  ])
  expect(await balance(scene, shop.accounts.clearing)).toBe(0n)

  // An explicit lot that is short goes short on its own part only.
  const lots = await erp.inventory.stockByLot(ctx, { itemId: medicine })
  const fresh = lots.find((entry) => entry.code === 'FRESH')
  const named = await erp.inventory.issue(ctx, {
    locationId: scene.kampala,
    lines: [{ itemId: medicine, lots: [{ lotId: fresh?.lotId ?? '', quantity: '5' }] }],
    shortfall: 'record',
    idempotencyKey: 'named',
  })
  expect(named.lines).toMatchObject([{ quantity: '-2', lotId: fresh?.lotId }])
  expect((await shortfalls(scene, 'open')).map((row) => [row.quantity, row.reason])).toEqual([
    ['3', 'none_left'],
  ])
  await expectSound(scene)

  // An item with lots and no stock at all.
  const empty = await erp.catalog.create(ctx, {
    code: 'MED-2',
    name: 'Paracetamol',
    unit: 'unit',
    unitPrice: ugx(500n),
  })
  await erp.inventory.track(ctx, empty.id)
  await erp.inventory.setTracking(ctx, { itemId: empty.id, tracking: 'lot' })
  await sell(scene, 'none', '2', empty.id)
  const [none] = await shortfalls(scene, 'open').then((rows) =>
    rows.filter((row) => row.itemId === empty.id),
  )
  expect(none).toMatchObject({ quantity: '2', reason: 'none_left', unvalued: true })
  expect(none?.estimatedValue.amount).toBe(0n)
}

async function neverHadStock(scene: Scene) {
  const { erp, ctx, shop } = scene
  const item = await erp.catalog.create(ctx, {
    code: 'NEW-1',
    name: 'New switch',
    unit: 'unit',
    unitPrice: ugx(90_000n),
  })
  await erp.inventory.track(ctx, item.id)
  const move = await sell(scene, 'first', '2', item.id)
  expect(move.journalId).toBeNull()
  const [short] = await shortfalls(scene)
  expect(short).toMatchObject({ quantity: '2', unvalued: true })
  expect(short?.estimatedValue.amount).toBe(0n)
  const grn = await receive(scene, 'grn', '2', 100_000n, { itemId: item.id })
  expect(grn.lines).toEqual([])
  expect((await shortfalls(scene))[0]).toMatchObject({ status: 'settled', quantity: '0' })
  expect(await expectJournalBalanced(scene, grn.journalId)).toEqual([-200_000n, 200_000n])
  // The real cost reaches cost of sale at settlement.
  expect(await balance(scene, shop.accounts.cogs)).toBe(200_000n)
  expect(await balance(scene, shop.accounts.clearing)).toBe(0n)
  const [stock] = await erp.inventory.items(ctx, [item.id])
  expect(stock?.quantity).toBe('0')
  await expectSound(scene)
}

async function writeOff(scene: Scene) {
  const { erp, ctx, shop } = scene
  await receive(scene, 'open', '1', 300_000n)
  await sell(scene, 'one', '1')
  await sell(scene, 'two', '1')
  const [open] = await shortfalls(scene, 'open')
  const written = await erp.inventory.shortfalls.writeOff(ctx, open?.id ?? '', {
    reason: 'Counted twice at the till',
  })
  expect(written).toMatchObject({
    status: 'written_off',
    writeOffReason: 'Counted twice at the till',
  })
  expect(written.openValue.amount).toBe(0n)
  expect(await balance(scene, shop.accounts.clearing)).toBe(0n)
  expect(await balance(scene, shop.accounts.shortage)).toBe(-300_000n)
  // Again changes nothing.
  const again = await erp.inventory.shortfalls.writeOff(ctx, open?.id ?? '', { reason: 'Again' })
  expect(again.writeOffReason).toBe('Counted twice at the till')
  expect(await balance(scene, shop.accounts.shortage)).toBe(-300_000n)
  // A later receipt is stocked in full: the shortfall can no longer be settled.
  const grn = await receive(scene, 'grn', '2', 300_000n)
  expect(grn.lines).toMatchObject([{ quantity: '2' }])
  expect(await level(scene)).toBe('2')
  // A settled shortfall cannot be written off.
  await sell(scene, 'three', '5')
  await receive(scene, 'grn-2', '3', 300_000n)
  const [settled] = await shortfalls(scene, 'settled')
  await expectCode(
    erp.inventory.shortfalls.writeOff(ctx, settled?.id ?? '', { reason: 'Too late' }),
    'SHORTFALL_NOT_OPEN',
  )
  // The owner's permission is its own.
  const clerk = storeCtx('u_clerk', ['inventory.read', 'inventory.write'])
  await sell(scene, 'four', '9')
  const [next] = await shortfalls(scene, 'open')
  await expectCode(
    erp.inventory.shortfalls.writeOff(clerk, next?.id ?? '', { reason: 'Not allowed' }),
    'FORBIDDEN',
  )
  await expectSound(scene)
}

async function replayAndEvents(scene: Scene) {
  const { erp, ctx, db } = scene
  await receive(scene, 'open', '1', 300_000n)
  const first = await sell(scene, 'dup', '3')
  const replay = await sell(scene, 'dup', '3')
  expect(replay.id).toBe(first.id)
  expect(await shortfalls(scene)).toHaveLength(1)
  await expectCode(sell(scene, 'dup', '4'), 'IDEMPOTENCY_CONFLICT')
  expect(await shortfalls(scene)).toHaveLength(1)
  const grn = await receive(scene, 'grn', '2', 300_000n)
  const replayed = await receive(scene, 'grn', '2', 300_000n)
  expect(replayed.id).toBe(grn.id)
  const types: string[] = []
  const relay = createOutboxRelay({
    db: db.executor,
    engine: db.engine,
    clock: new FixedClock(`${TODAY}T09:00:00Z`),
    publish: async (event) => {
      types.push(event.type)
    },
  })
  await relay.runOnce()
  expect(types.filter((type) => type === 'inventory.shortfall.recorded')).toHaveLength(1)
  expect(types.filter((type) => type === 'inventory.shortfall.settled')).toHaveLength(1)
  expect((await shortfalls(scene))[0]).toMatchObject({ status: 'settled' })
  expect((await erp.inventory.moves(ctx)).filter((move) => move.reference === null)).toHaveLength(3)
  await expectSound(scene)
}

async function transferShortfall(scene: Scene) {
  const { erp, ctx, shop } = scene
  await receive(scene, 'open', '2', 300_000n)
  const move = await erp.inventory.transfer(ctx, {
    fromLocationId: scene.kampala,
    toLocationId: shop.locations.jinja,
    lines: [{ itemId: scene.router, quantity: '5' }],
    shortfall: 'record',
    idempotencyKey: 'ship',
  })
  expect(move.lines.map((line) => line.quantity)).toEqual(['-2', '2'])
  const [short] = await shortfalls(scene)
  expect(short).toMatchObject({ quantity: '3', locationId: scene.kampala })
  expect(await expectJournalBalanced(scene, move.journalId)).toHaveLength(2)
  expect(await balance(scene, shop.accounts.clearing)).toBe(-900_000n)
  const undone = await erp.inventory.reverse(ctx, move.id, { reason: 'Wrong branch' })
  expect(undone.kind).toBe('reversal')
  expect(await shortfalls(scene, 'open')).toEqual([])
  expect(await balance(scene, shop.accounts.clearing)).toBe(0n)
  expect(await level(scene)).toBe('2')
  await expectSound(scene)
}

/** Reversing an issue that recorded a shortfall puts everything back, whether or not the shortfall was settled. */
async function reversals(scene: Scene) {
  const { erp, ctx } = scene
  await receive(scene, 'open', '4', 300_000n)

  // A sale that took stock and recorded a shortfall, reversed at once.
  let before = await books(scene)
  const sale = await sell(scene, 'sale', '7')
  expect(await shortfalls(scene, 'open')).toHaveLength(1)
  const undone = await erp.inventory.reverse(ctx, sale.id, { reason: 'Customer left' })
  expect(await books(scene)).toEqual(before)
  expect((await shortfalls(scene, 'reversed')).map((row) => row.quantity)).toEqual(['0'])
  expect(undone.lines).toHaveLength(1)
  await expectSound(scene)

  // A receipt that settled shortfalls, reversed at once: they open again.
  await sell(scene, 'sale-2', '6')
  await sell(scene, 'sale-3', '2')
  before = await books(scene)
  const grn = await receive(scene, 'grn', '3', 300_000n)
  expect(await shortfalls(scene, 'open')).toHaveLength(1)
  await erp.inventory.reverse(ctx, grn.id, { reason: 'Wrong delivery' })
  expect(await books(scene)).toEqual(before)
  await expectSound(scene)

  // A sale part-settled by a later receipt: the settled part comes back as stock at its settled value.
  await receive(scene, 'grn-2', '1', 330_000n)
  expect(await level(scene)).toBe('0')
  const [partly] = await shortfalls(scene, 'open')
  expect(partly?.settlements).toHaveLength(1)
  const partlyMove = partly?.moveId ?? ''
  const reversed = await erp.inventory.reverse(ctx, partlyMove, { reason: 'Sale cancelled' })
  expect(reversed.lines.map((line) => line.quantity)).toContain('1')
  expect(await shortfalls(scene, 'open')).toHaveLength(1)
  await expectSound(scene)
  // The receipt that settled a shortfall of a reversed sale cannot be undone.
  const settledBy = (await shortfalls(scene, 'reversed')).flatMap((row) =>
    row.settlements.map((entry) => entry.moveId),
  )
  expect(settledBy).toHaveLength(1)
  await expectCode(
    erp.inventory.reverse(ctx, settledBy[0] ?? '', { reason: 'Too late' }),
    'SHORTFALL_REVERSED',
  )
  // A written-off shortfall cannot be reversed with its sale.
  const [rest] = await shortfalls(scene, 'open')
  await erp.inventory.shortfalls.writeOff(ctx, rest?.id ?? '', { reason: 'Gone' })
  await expectCode(
    erp.inventory.reverse(ctx, rest?.moveId ?? '', { reason: 'Undo' }),
    'SHORTFALL_WRITTEN_OFF',
  )
  await expectSound(scene)
}

/** Deterministic pseudo-random numbers, so a failure can be replayed. */
function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state % below
  }
}

/**
 * Many sales past stock and receipts at a steady cost. After each, the move is
 * undone and the books, balances, lots, layers and shortfalls are what they were
 * before it.
 */
async function reversalProperty(scene: Scene, seed: number, steps: number) {
  const { erp, ctx } = scene
  const next = random(seed)
  await receive(scene, 'open', '3', 120_000n)
  for (let step = 0; step < steps; step += 1) {
    const quantity = String(1 + next(5))
    const before = await books(scene)
    const kind = next(3)
    const move =
      kind === 0
        ? await receive(scene, `walk-${step}`, quantity, 120_000n)
        : await sell(scene, `walk-${step}`, quantity)
    // Keep some moves, to build up shortfalls and settle them later.
    if (next(2) === 0) continue
    await erp.inventory.reverse(ctx, move.id, { reason: `walk ${step}` })
    expect(
      await books(scene),
      `step ${step} (${kind === 0 ? 'receipt' : 'sale'} of ${quantity})`,
    ).toEqual(before)
  }
  await expectSound(scene)
}

async function reversalOfLotsAndLayers(scene: Scene) {
  const { erp, ctx } = scene
  const item = await erp.catalog.create(ctx, {
    code: 'LOT-1',
    name: 'Yoghurt',
    unit: 'unit',
    unitPrice: ugx(2_000n),
  })
  await erp.inventory.track(ctx, item.id)
  await erp.inventory.setTracking(ctx, { itemId: item.id, tracking: 'lot' })
  await receive(scene, 'a', '3', 1_000n, { itemId: item.id, lot: 'A' })
  let before = await books(scene)
  const sale = await sell(scene, 'sale', '5', item.id)
  await erp.inventory.reverse(ctx, sale.id, { reason: 'Back' })
  expect(await books(scene)).toEqual(before)
  await sell(scene, 'sale-2', '5', item.id)
  before = await books(scene)
  const grn = await receive(scene, 'b', '4', 1_000n, { itemId: item.id, lot: 'B' })
  const [settled] = await shortfalls(scene, 'open')
  expect(settled).toBeUndefined()
  expect(grn.lines).toMatchObject([{ quantity: '2' }])
  await erp.inventory.reverse(ctx, grn.id, { reason: 'Wrong lot' })
  expect(await books(scene)).toEqual(before)
  await expectSound(scene)
}

async function concurrentSales(scene: Scene) {
  const { erp, ctx, db } = scene
  await receive(scene, 'open', '1', 300_000n)
  const till = (n: number) =>
    db.inTransaction((tx) =>
      erp.withTx(tx).inventory.issue(ctx, {
        locationId: scene.kampala,
        lines: [{ itemId: scene.router, quantity: '1' }],
        shortfall: 'record',
        idempotencyKey: `phone-${n}`,
      }),
    )
  const results = await Promise.allSettled([till(1), till(2)])
  expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
  const open = await shortfalls(scene, 'open')
  expect(open).toHaveLength(1)
  expect(open[0]).toMatchObject({ quantity: '1' })
  expect(await level(scene)).toBe('0')
  await expectSound(scene)
}

const invoiceOf = (scene: Scene, key: string, quantity: string) =>
  scene.erp.documents.issueInvoice(scene.ctx, {
    partyId: scene.shop.customer,
    currency: 'UGX',
    occurredOn: '2026-09-01',
    idempotencyKey: key,
    lines: [
      {
        description: 'Router',
        itemId: scene.router,
        quantity,
        unitPrice: ugx(450_000n),
        taxCode: 'VAT18',
      },
    ],
  })

async function invoicesPastStock(scene: Scene) {
  const { erp, ctx, shop } = scene
  await receive(scene, 'open', '2', 300_000n)

  // By default an invoice for more than the stock is refused, and nothing is written.
  // The refused command is undone inside the host's transaction, which goes on.
  const before = await books(scene)
  const invoices = (await erp.documents.list(ctx, { type: 'invoice' })).length
  await scene.db.inTransaction(async (tx) => {
    const inside = { ...scene, erp: erp.withTx(tx) }
    await expectCode(invoiceOf(inside, 'inv-refused', '5'), 'INSUFFICIENT_STOCK')
    expect(await books(inside)).toEqual(before)
  })
  expect(await books(scene)).toEqual(before)
  expect((await erp.documents.list(ctx, { type: 'invoice' })).length).toBe(invoices)

  // With the setting at record it is accepted and the shortage is flagged against the document.
  await erp.settings.set(ctx, 'inventory.document_shortfall', 'record')
  const invoice = await invoiceOf(scene, 'inv-accepted', '5')
  const [move] = await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: invoice.id })
  expect(move?.lines.map((line) => line.quantity)).toEqual(['-2'])
  const [short] = await shortfalls(scene, 'open')
  expect(short).toMatchObject({
    quantity: '3',
    moveId: move?.id,
    source: { type: 'document', id: invoice.id },
  })
  expect(short?.openValue.amount).toBe(900_000n)
  await expectJournalBalanced(scene, move?.journalId ?? null)
  expect(await balance(scene, shop.accounts.clearing)).toBe(-900_000n)
  await expectSound(scene)

  // Voiding the invoice reverses the open shortfall.
  await erp.documents.void(ctx, invoice.id, 'Customer cancelled', '2026-09-02')
  expect(await shortfalls(scene, 'open')).toEqual([])
  expect(await balance(scene, shop.accounts.clearing)).toBe(0n)
  expect(await level(scene)).toBe('2')
  await expectSound(scene)

  // A bill for the item settles a shortfall.
  const second = await invoiceOf(scene, 'inv-again', '4')
  const [again] = await shortfalls(scene, 'open')
  expect(again).toMatchObject({ quantity: '2', source: { type: 'document', id: second.id } })
  await erp.documents.issue(ctx, 'bill', {
    partyId: shop.supplier,
    currency: 'UGX',
    occurredOn: '2026-09-03',
    idempotencyKey: 'bill-settles',
    lines: [
      {
        description: 'Router',
        itemId: scene.router,
        quantity: '6',
        unitPrice: ugx(320_000n),
        taxCode: 'VAT18',
      },
    ],
  })
  expect((await shortfalls(scene, 'settled')).map((row) => row.quantity)).toEqual(['0'])
  expect(await level(scene)).toBe('4')
  expect(await balance(scene, shop.accounts.clearing)).toBe(0n)
  await expectSound(scene)

  // Anything but reject or record is refused.
  await erp.settings.set(ctx, 'inventory.document_shortfall', 'sometimes')
  await scene.db.inTransaction(async (tx) => {
    await expectCode(
      invoiceOf({ ...scene, erp: erp.withTx(tx) }, 'inv-bad-setting', '1'),
      'INVALID_INPUT',
    )
  })
}

// ---- runners -------------------------------------------------------------------

async function run(db: TestDatabase, work: (scene: Scene) => Promise<unknown>, costing?: 'fifo') {
  const scene = await boot(db, costing)
  try {
    await work(scene)
  } finally {
    await db.close()
  }
}

type Open = () => Promise<TestDatabase>

function suite(open: Open, concurrent = true) {
  it('rejects by default, exactly as before', async () => run(await open(), rejectIsTheDefault))
  it('accepts a second sale of the last unit and flags it', async () =>
    run(await open(), twoSalesOfTheLastUnit))
  it('takes what is there and records the rest, at the average', async () =>
    run(await open(), async (scene) => {
      const { estimate } = await biggerThanStock(scene)
      // 3 of the average 312,000 (1,560,000 for 5 units).
      expect(estimate).toBe(936_000n)
    }))
  it('takes what is there and records the rest, from FIFO layers', async () =>
    run(
      await open(),
      async (scene) => {
        const { estimate } = await biggerThanStock(scene)
        // 3 at the newest layer's 330,000.
        expect(estimate).toBe(990_000n)
      },
      'fifo',
    ))
  it('settles the oldest shortfall first, in parts', async () =>
    run(await open(), receiptSettlesOldestFirst))
  it('settles under FIFO too', async () => run(await open(), receiptSettlesOldestFirst, 'fifo'))
  it('works with lots, expiry and named lots', async () => run(await open(), lotsAndExpiry))
  it('values an item that never had stock at nothing, and books the cost at settlement', async () =>
    run(await open(), neverHadStock))
  it('writes a shortfall off', async () => run(await open(), writeOff))
  it('replays a key without a second shortfall, and emits each event once', async () =>
    run(await open(), replayAndEvents))
  it('lets invoices sell past stock when the setting says so', async () =>
    run(await open(), invoicesPastStock))
  it('records a shortfall on a transfer', async () => run(await open(), transferShortfall))
  it('undoes moves that recorded or settled shortfalls', async () => run(await open(), reversals))
  it('undoes moves exactly (moving average)', async () =>
    run(await open(), (scene) => reversalProperty(scene, 7, 40)))
  it('undoes moves exactly (FIFO)', async () =>
    run(await open(), (scene) => reversalProperty(scene, 11, 40), 'fifo'))
  it('undoes moves of lot-tracked items', async () => run(await open(), reversalOfLotsAndLayers))
  if (concurrent) {
    it('ends with one shortfall when two phones sell the last unit', async () =>
      run(await open(), concurrentSales))
  }
}

describe('selling past stock on sqlite', () => {
  suite(async () => openSqlite(), false)
})

describe.skipIf(engineUrls.postgres === undefined)('selling past stock on postgres', () => {
  suite(async () => {
    if (engineUrls.postgres === undefined) throw new Error('no postgres')
    return openPostgres(engineUrls.postgres)
  })
})

describe.skipIf(engineUrls.mysql === undefined)('selling past stock on mysql', () => {
  suite(async () => {
    if (engineUrls.mysql === undefined) throw new Error('no mysql')
    return openMysql(engineUrls.mysql)
  })
})
