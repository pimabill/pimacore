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

/** The day the shop's clock shows in these tests. */
const TODAY = '2026-09-01'

async function boot(db: TestDatabase) {
  const erp = await bootErp({
    db,
    modules: buildInventoryModules(),
    clock: new FixedClock(`${TODAY}T08:00:00Z`),
  })
  const ctx = storeCtx('u_storekeeper', [
    ...(storeCtx().permissions ?? []),
    'audit.read',
    'audit.write',
    'audit.verify',
  ])
  return { erp, ctx, shop: await setUpShop(erp, ctx) }
}

async function lotItem(
  erp: InventoryErp,
  ctx: Ctx,
  code: string,
  tracking: 'lot' | 'lot_expiry',
): Promise<string> {
  const item = await erp.catalog.create(ctx, {
    code,
    name: `Item ${code}`,
    unit: 'unit',
    unitPrice: ugx(5_000n),
  })
  await erp.inventory.track(ctx, item.id)
  await erp.inventory.setTracking(ctx, { itemId: item.id, tracking })
  return item.id
}

interface Receipt {
  itemId: string
  lot: string
  quantity: string
  cost: bigint
  on: string
  expiresOn?: string
}

async function receive(
  erp: InventoryErp,
  ctx: Ctx,
  locationId: string,
  entry: Receipt,
): Promise<{ moveId: string; lotId: string }> {
  const move = await erp.inventory.receive(ctx, {
    locationId,
    occurredOn: entry.on,
    lines: [
      {
        itemId: entry.itemId,
        quantity: entry.quantity,
        unitCost: ugx(entry.cost),
        lot: entry.lot,
        ...(entry.expiresOn === undefined ? {} : { expiresOn: entry.expiresOn }),
      },
    ],
    idempotencyKey: `grn-${entry.itemId}-${entry.lot}-${entry.on}-${entry.quantity}`,
  })
  const lotId = move.lines[0]?.lotId
  if (lotId === null || lotId === undefined) throw new Error('receipt line has no lot')
  return { moveId: move.id, lotId }
}

interface Snapshot {
  readonly lots: readonly string[]
  readonly itemQuantity: string
  readonly itemValue: bigint
  readonly moves: number
}

/** Everything the books say about one item, to compare before and after a move. */
async function snapshot(erp: InventoryErp, ctx: Ctx, itemId: string): Promise<Snapshot> {
  const lots = await erp.inventory.stockByLot(ctx, { itemId })
  const [item] = await erp.inventory.items(ctx, [itemId])
  return {
    lots: lots
      .map((lot) => `${lot.code}@${lot.locationId}=${lot.quantity}/${lot.value.amount}`)
      .sort(),
    itemQuantity: item?.quantity ?? '?',
    itemValue: item?.value.amount ?? -1n,
    moves: (await erp.inventory.moves(ctx, { limit: 500 })).length,
  }
}

const quantities = (stock: readonly { code: string; quantity: string }[]) =>
  Object.fromEntries(stock.map((lot) => [lot.code, lot.quantity]))

/** The invariant of the ADR: lot balances are a breakdown of the location balances and the item's value. */
async function expectLotsAddUp(erp: InventoryErp, ctx: Ctx, itemIds: readonly string[]) {
  const levels = await erp.inventory.levels(ctx)
  const lots = await erp.inventory.stockByLot(ctx, { includeEmpty: true })
  for (const itemId of itemIds) {
    const [item] = await erp.inventory.items(ctx, [itemId])
    for (const level of levels.filter((row) => row.itemId === itemId)) {
      const sum = lots
        .filter((lot) => lot.itemId === itemId && lot.locationId === level.locationId)
        .reduce((total, lot) => total + toMicro(lot.quantity), 0n)
      expect(sum, `lots of ${itemId} at ${level.locationId}`).toBe(toMicro(level.quantity))
    }
    const value = lots
      .filter((lot) => lot.itemId === itemId)
      .reduce((total, lot) => total + lot.value.amount, 0n)
    expect(value, `value of lots of ${itemId}`).toBe(item?.value.amount)
  }
  expect((await erp.inventory.verify(ctx)).issues).toEqual([])
}

function toMicro(quantity: string): bigint {
  const [whole = '0', fraction = ''] = quantity.split('.')
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))
}

/** Setting how an item is tracked, and what each kind of tracking asks of a receipt. */
async function trackingFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala } = shop.locations
  const widget = await erp.catalog.create(ctx, {
    code: 'W-1',
    name: 'Widget',
    unit: 'unit',
    unitPrice: ugx(1_000n),
  })
  await expectCode(
    erp.inventory.setTracking(ctx, { itemId: widget.id, tracking: 'lot' }),
    'INVALID_INPUT',
  )
  const tracked = await erp.inventory.track(ctx, widget.id)
  expect(tracked.tracking).toBe('none')

  // Plain items refuse lots.
  await expectCode(
    erp.inventory.receive(ctx, {
      locationId: kampala,
      lines: [{ itemId: widget.id, quantity: '1', unitCost: ugx(100n), lot: 'B1' }],
      idempotencyKey: 'plain-with-lot',
    }),
    'INVALID_INPUT',
  )

  // With stock, tracking is locked in both directions.
  await erp.inventory.receive(ctx, {
    locationId: kampala,
    lines: [{ itemId: widget.id, quantity: '4', unitCost: ugx(100n) }],
    idempotencyKey: 'plain-grn',
  })
  await expectCode(
    erp.inventory.setTracking(ctx, { itemId: widget.id, tracking: 'lot' }),
    'TRACKING_LOCKED',
  )
  // Saying what is already so changes nothing, even with stock.
  expect(
    (await erp.inventory.setTracking(ctx, { itemId: widget.id, tracking: 'none' })).tracking,
  ).toBe('none')
  await erp.inventory.issue(ctx, {
    locationId: kampala,
    lines: [{ itemId: widget.id, quantity: '4' }],
    idempotencyKey: 'plain-clear',
  })
  const lotted = await erp.inventory.setTracking(ctx, { itemId: widget.id, tracking: 'lot_expiry' })
  expect(lotted.tracking).toBe('lot_expiry')

  // A receipt names its lot, and an expiry for lot_expiry.
  const line = (extra: { lot?: string; expiresOn?: string }) => ({
    locationId: kampala,
    occurredOn: '2026-07-01',
    lines: [{ itemId: widget.id, quantity: '10', unitCost: ugx(100n), ...extra }],
    idempotencyKey: `try-${JSON.stringify(extra)}`,
  })
  await expectCode(erp.inventory.receive(ctx, line({})), 'LOT_REQUIRED')
  await expectCode(erp.inventory.receive(ctx, line({ lot: 'B1' })), 'EXPIRY_REQUIRED')
  await expectCode(erp.inventory.receive(ctx, line({ expiresOn: '2027-01-01' })), 'INVALID_INPUT')
  const first = await erp.inventory.receive(ctx, line({ lot: 'B1', expiresOn: '2027-01-01' }))
  expect(first.lines[0]?.lotId).not.toBeNull()

  // The same code adds to the lot; another expiry for it is refused.
  const again = await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-02',
    lines: [
      { itemId: widget.id, quantity: '5', unitCost: ugx(120n), lot: 'B1', expiresOn: '2027-01-01' },
    ],
    idempotencyKey: 'grn-b1-more',
  })
  expect(again.lines[0]?.lotId).toBe(first.lines[0]?.lotId)
  await expectCode(
    erp.inventory.receive(ctx, {
      locationId: kampala,
      lines: [
        {
          itemId: widget.id,
          quantity: '5',
          unitCost: ugx(120n),
          lot: 'B1',
          expiresOn: '2027-02-01',
        },
      ],
      idempotencyKey: 'grn-b1-wrong-expiry',
    }),
    'LOT_EXPIRY_MISMATCH',
  )
  const stock = await erp.inventory.stockByLot(ctx, { itemId: widget.id })
  expect(stock).toHaveLength(1)
  expect(stock[0]).toMatchObject({
    code: 'B1',
    quantity: '15',
    expiresOn: '2027-01-01',
    receivedOn: '2026-07-01',
    expired: false,
  })
  expect(stock[0]?.value.amount).toBe(1_600n)

  // With stock again, the lock is back.
  await expectCode(
    erp.inventory.setTracking(ctx, { itemId: widget.id, tracking: 'none' }),
    'TRACKING_LOCKED',
  )

  // A plain lot item takes no expiry.
  const rice = await lotItem(erp, ctx, 'RICE-1', 'lot')
  await expectCode(
    erp.inventory.receive(ctx, {
      locationId: kampala,
      lines: [
        { itemId: rice, quantity: '1', unitCost: ugx(100n), lot: 'R1', expiresOn: '2027-01-01' },
      ],
      idempotencyKey: 'rice-expiry',
    }),
    'INVALID_INPUT',
  )

  // A bill cannot receive lot stock, since its lines carry no lot.
  await expectCode(
    erp.documents.issue(ctx, 'bill', {
      partyId: shop.supplier,
      currency: 'UGX',
      occurredOn: '2026-08-10',
      idempotencyKey: 'bill-with-lots',
      lines: [
        {
          description: 'Rice',
          itemId: rice,
          quantity: '2',
          unitPrice: ugx(100n),
          taxCode: 'VAT18',
        },
      ],
    }),
    'LOT_REQUIRED',
  )
  await expectLotsAddUp(erp, ctx, [widget.id, rice])
}

/** FEFO and FIFO picking, ties, expired lots, and nothing written when stock runs short. */
async function pickingFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala } = shop.locations
  const med = await lotItem(erp, ctx, 'MED-1', 'lot_expiry')
  const at = (lot: string, quantity: string, on: string, expiresOn: string, cost = 1_000n) =>
    receive(erp, ctx, kampala, { itemId: med, lot, quantity, cost, on, expiresOn })

  const late = await at('LATE', '10', '2026-07-01', '2026-12-01')
  const tieB = await at('TIE-B', '10', '2026-07-05', '2026-10-01', 1_200n)
  const tieA = await at('TIE-A', '10', '2026-07-03', '2026-10-01', 1_200n)
  const tieC = await at('TIE-C', '10', '2026-07-03', '2026-10-01', 1_200n)
  const gone = await at('GONE', '5', '2026-06-15', '2026-08-15', 900n)

  // Earliest expiry first; among equal expiries the oldest receipt; then the lot created first.
  const first = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [{ itemId: med, quantity: '25' }],
    idempotencyKey: 'fefo-1',
  })
  expect(first.lines.map((entry) => [entry.lotId, entry.quantity])).toEqual([
    [tieA.lotId, '-10'],
    [tieC.lotId, '-10'],
    [tieB.lotId, '-5'],
  ])
  // 25 of 45 units leave at the item's average cost: 50,500 × 25 / 45 = 28,056 (half up).
  // The lines share it out by quantity, the last taking the remainder, and add up to it.
  expect(first.lines.map((entry) => entry.value.amount)).toEqual([-11_222n, -11_222n, -5_612n])
  expect((await erp.inventory.items(ctx, [med]))[0]?.value.amount).toBe(22_444n)
  await expectLotsAddUp(erp, ctx, [med])

  // The expired lot is skipped even when it would complete the quantity.
  const before = await snapshot(erp, ctx, med)
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      occurredOn: TODAY,
      lines: [{ itemId: med, quantity: '16' }],
      idempotencyKey: 'fefo-short',
    }),
    'INSUFFICIENT_STOCK',
  )
  expect(await snapshot(erp, ctx, med)).toEqual(before)

  // An explicit pick of the expired lot needs allowExpired, and is audited.
  const namedLine = { itemId: med, lots: [{ lotId: gone.lotId, quantity: '2' }] }
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      occurredOn: TODAY,
      lines: [namedLine],
      idempotencyKey: 'expired-no',
    }),
    'LOT_EXPIRED',
  )
  expect(await snapshot(erp, ctx, med)).toEqual(before)
  const allowed = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [{ ...namedLine, allowExpired: true }],
    idempotencyKey: 'expired-yes',
  })
  expect(allowed.lines).toMatchObject([{ lotId: gone.lotId, quantity: '-2' }])
  const trail = await erp.audit.timeline(ctx, 'inventory_move', allowed.id)
  expect(trail[0]?.changes.expired_lots_taken?.to).toBe(gone.lotId)
  const ordinary = await erp.audit.timeline(ctx, 'inventory_move', first.id)
  expect(ordinary[0]?.changes.expired_lots_taken).toBeUndefined()
  // allowExpired alone, or with a rule, is not a way to widen automatic picking.
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: med, quantity: '1', allowExpired: true }],
      idempotencyKey: 'expired-auto',
    }),
    'INVALID_INPUT',
  )
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: med, lots: [{ lotId: late.lotId, quantity: '1' }], pick: 'fifo' }],
      idempotencyKey: 'both',
    }),
    'INVALID_INPUT',
  )
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: med, quantity: '2', lots: [{ lotId: late.lotId, quantity: '1' }] }],
      idempotencyKey: 'sum-mismatch',
    }),
    'INVALID_INPUT',
  )
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: med }],
      idempotencyKey: 'no-quantity',
    }),
    'INVALID_INPUT',
  )
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: med, lots: [{ lotId: 'nope', quantity: '1' }] }],
      idempotencyKey: 'unknown-lot',
    }),
    'LOT_UNKNOWN',
  )
  // A lot of another item is no lot of this one.
  const other = await lotItem(erp, ctx, 'MED-2', 'lot_expiry')
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: other, lots: [{ lotId: late.lotId, quantity: '1' }] }],
      idempotencyKey: 'other-items-lot',
    }),
    'LOT_UNKNOWN',
  )

  // An explicit pick that asks a lot for more than it holds is refused, writing nothing.
  const mid = await snapshot(erp, ctx, med)
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      occurredOn: TODAY,
      lines: [
        {
          itemId: med,
          lots: [
            { lotId: late.lotId, quantity: '4' },
            { lotId: tieB.lotId, quantity: '6' },
          ],
        },
      ],
      idempotencyKey: 'lot-short',
    }),
    'INSUFFICIENT_STOCK',
  )
  expect(await snapshot(erp, ctx, med)).toEqual(mid)

  // Explicit lots, in any order, with a share of the cost each.
  const explicit = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [
      {
        itemId: med,
        lots: [
          { lotId: late.lotId, quantity: '3' },
          { lotId: tieB.lotId, quantity: '1' },
        ],
      },
    ],
    idempotencyKey: 'explicit-1',
  })
  expect(explicit.lines.map((entry) => [entry.lotId, entry.quantity])).toEqual([
    [late.lotId, '-3'],
    [tieB.lotId, '-1'],
  ])

  // FIFO on a lot_expiry item picks by receipt, whatever the expiry.
  const fifo = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [{ itemId: med, quantity: '2', pick: 'fifo' }],
    idempotencyKey: 'fifo-on-expiry-item',
  })
  expect(fifo.lines.map((entry) => entry.lotId)).toEqual([late.lotId])

  // A plain lot item defaults to FIFO, oldest receipt first, with ties by creation.
  const rice = await lotItem(erp, ctx, 'RICE-2', 'lot')
  const r2 = await receive(erp, ctx, kampala, {
    itemId: rice,
    lot: 'R-2',
    quantity: '10',
    cost: 100n,
    on: '2026-07-10',
  })
  const r1 = await receive(erp, ctx, kampala, {
    itemId: rice,
    lot: 'R-1',
    quantity: '10',
    cost: 110n,
    on: '2026-07-04',
  })
  const r3 = await receive(erp, ctx, kampala, {
    itemId: rice,
    lot: 'R-3',
    quantity: '10',
    cost: 120n,
    on: '2026-07-04',
  })
  const ricePick = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [{ itemId: rice, quantity: '25' }],
    idempotencyKey: 'rice-fifo',
  })
  expect(ricePick.lines.map((entry) => [entry.lotId, entry.quantity])).toEqual([
    [r1.lotId, '-10'],
    [r3.lotId, '-10'],
    [r2.lotId, '-5'],
  ])
  const nothingLeft = await erp.inventory.stockByLot(ctx, { itemId: rice })
  expect(quantities(nothingLeft)).toEqual({ 'R-2': '5' })
  expect(await erp.inventory.stockByLot(ctx, { itemId: rice, includeEmpty: true })).toHaveLength(3)
  await expectLotsAddUp(erp, ctx, [med, rice, other])
  void tieC
}

/** Transfers carry lots and their value; counts work lot by lot. */
async function transferAndCountFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala, jinja } = shop.locations
  const med = await lotItem(erp, ctx, 'MED-T', 'lot_expiry')
  const a = await receive(erp, ctx, kampala, {
    itemId: med,
    lot: 'A',
    quantity: '10',
    cost: 1_000n,
    on: '2026-07-01',
    expiresOn: '2026-12-01',
  })
  const b = await receive(erp, ctx, kampala, {
    itemId: med,
    lot: 'B',
    quantity: '10',
    cost: 1_500n,
    on: '2026-07-02',
    expiresOn: '2026-10-01',
  })
  const c = await receive(erp, ctx, kampala, {
    itemId: med,
    lot: 'C',
    quantity: '3',
    cost: 800n,
    on: '2026-06-01',
    expiresOn: '2026-08-01',
  })

  // A transfer picks like an issue: B first (expires first), then A; expired C stays.
  const moved = await erp.inventory.transfer(ctx, {
    fromLocationId: kampala,
    toLocationId: jinja,
    occurredOn: TODAY,
    lines: [{ itemId: med, quantity: '14' }],
    idempotencyKey: 'transfer-fefo',
  })
  expect(moved.journalId).toBeNull()
  expect(moved.lines.map((entry) => [entry.locationId, entry.lotId, entry.quantity])).toEqual([
    [kampala, b.lotId, '-10'],
    [jinja, b.lotId, '10'],
    [kampala, a.lotId, '-4'],
    [jinja, a.lotId, '4'],
  ])
  const inJinja = await erp.inventory.stockByLot(ctx, { itemId: med, locationId: jinja })
  expect(quantities(inJinja)).toEqual({ A: '4', B: '10' })
  // Lot value travels with the lot: 10 at 1,500, and 4 at 1,000.
  expect(inJinja.map((entry) => [entry.code, entry.value.amount])).toEqual([
    ['A', 4_000n],
    ['B', 15_000n],
  ])
  expect(
    quantities(await erp.inventory.stockByLot(ctx, { itemId: med, locationId: kampala })),
  ).toEqual({ A: '6', C: '3' })
  await expectLotsAddUp(erp, ctx, [med])

  // The expired lot moves only when named, and only knowingly.
  const expiredLine = { itemId: med, lots: [{ lotId: c.lotId, quantity: '1' }] }
  const transferC = { fromLocationId: kampala, toLocationId: jinja, occurredOn: TODAY }
  await expectCode(
    erp.inventory.transfer(ctx, {
      ...transferC,
      lines: [expiredLine],
      idempotencyKey: 'move-expired-no',
    }),
    'LOT_EXPIRED',
  )
  const before = await snapshot(erp, ctx, med)
  await expectCode(
    erp.inventory.transfer(ctx, {
      fromLocationId: kampala,
      toLocationId: jinja,
      occurredOn: TODAY,
      lines: [{ itemId: med, quantity: '7' }],
      idempotencyKey: 'transfer-short',
    }),
    'INSUFFICIENT_STOCK',
  )
  expect(await snapshot(erp, ctx, med)).toEqual(before)
  await erp.inventory.transfer(ctx, {
    ...transferC,
    lines: [{ ...expiredLine, allowExpired: true }],
    idempotencyKey: 'move-expired-yes',
  })

  // A count names the lot. Fewer is a loss at average cost, more a gain; an unseen lot is found.
  await expectCode(
    erp.inventory.count(ctx, {
      locationId: kampala,
      lines: [{ itemId: med, counted: '5' }],
      idempotencyKey: 'count-no-lot',
    }),
    'LOT_REQUIRED',
  )
  await expectCode(
    erp.inventory.count(ctx, {
      locationId: kampala,
      lines: [
        { itemId: med, counted: '5', lot: 'A', expiresOn: '2026-12-01' },
        { itemId: med, counted: '4', lot: 'A', expiresOn: '2026-12-01' },
      ],
      idempotencyKey: 'count-twice',
    }),
    'INVALID_INPUT',
  )
  const counted = await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [
      { itemId: med, counted: '5', lot: 'A', expiresOn: '2026-12-01' },
      { itemId: med, counted: '4', lot: 'C', expiresOn: '2026-08-01' },
      { itemId: med, counted: '2', lot: 'D', expiresOn: '2027-03-01' },
    ],
    idempotencyKey: 'count-kla',
  })
  // A is one short, C has two more than the books, and D was never booked.
  expect(counted.lines.map((entry) => entry.quantity)).toEqual(['-1', '2', '2'])
  expect(counted.lines[0]?.lotId).toBe(a.lotId)
  expect(
    quantities(await erp.inventory.stockByLot(ctx, { itemId: med, locationId: kampala })),
  ).toEqual({ A: '5', C: '4', D: '2' })
  await expectCode(
    erp.inventory.count(ctx, {
      locationId: kampala,
      lines: [{ itemId: med, counted: '1', lot: 'A', expiresOn: '2027-01-01' }],
      idempotencyKey: 'count-wrong-expiry',
    }),
    'LOT_EXPIRY_MISMATCH',
  )
  await expectLotsAddUp(erp, ctx, [med])
}

/** A reversal returns every lot to where it was. */
async function reversalFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala, jinja } = shop.locations
  const med = await lotItem(erp, ctx, 'MED-R', 'lot_expiry')
  const received = await receive(erp, ctx, kampala, {
    itemId: med,
    lot: 'X',
    quantity: '10',
    cost: 1_000n,
    on: '2026-07-01',
    expiresOn: '2026-12-01',
  })
  await receive(erp, ctx, kampala, {
    itemId: med,
    lot: 'Y',
    quantity: '10',
    cost: 1_400n,
    on: '2026-07-02',
    expiresOn: '2026-10-01',
  })
  const start = await snapshot(erp, ctx, med)

  const issued = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [{ itemId: med, quantity: '14' }],
    idempotencyKey: 'rev-issue',
  })
  expect((await snapshot(erp, ctx, med)).itemQuantity).toBe('6')
  await erp.inventory.reverse(ctx, issued.id, { reason: 'Sale cancelled', occurredOn: TODAY })
  const restored = await snapshot(erp, ctx, med)
  expect({ ...restored, moves: 0 }).toEqual({ ...start, moves: 0 })

  const transferred = await erp.inventory.transfer(ctx, {
    fromLocationId: kampala,
    toLocationId: jinja,
    occurredOn: TODAY,
    lines: [{ itemId: med, quantity: '12' }],
    idempotencyKey: 'rev-transfer',
  })
  await erp.inventory.reverse(ctx, transferred.id, { reason: 'Wrong branch', occurredOn: TODAY })
  expect({ ...(await snapshot(erp, ctx, med)), moves: 0 }).toEqual({ ...start, moves: 0 })

  const counted = await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: TODAY,
    lines: [{ itemId: med, counted: '8', lot: 'Y', expiresOn: '2026-10-01' }],
    idempotencyKey: 'rev-count',
  })
  expect(counted.lines[0]?.quantity).toBe('-2')
  await erp.inventory.reverse(ctx, counted.id, { reason: 'Miscounted', occurredOn: TODAY })
  expect((await snapshot(erp, ctx, med)).lots).toEqual(start.lots)

  // A receipt is reversed out of its own lot, even after the lot expired.
  await erp.inventory.reverse(ctx, received.moveId, {
    reason: 'Delivery rejected',
    occurredOn: '2026-12-15',
  })
  const stock = await erp.inventory.stockByLot(ctx, {
    itemId: med,
    locationId: kampala,
    includeEmpty: true,
  })
  expect(quantities(stock)).toEqual({ X: '0', Y: '10' })
  await expectCode(
    erp.inventory.reverse(ctx, received.moveId, { reason: 'again', idempotencyKey: 'second' }),
    'CONFLICT',
  )

  // Reversing an issue puts stock back into a lot that has since expired.
  const sold = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-11-15',
    lines: [
      {
        itemId: med,
        lots: [{ lotId: stock.find((entry) => entry.code === 'Y')?.lotId ?? '', quantity: '3' }],
        allowExpired: true,
      },
    ],
    idempotencyKey: 'sold-y',
  })
  await erp.inventory.reverse(ctx, sold.id, { reason: 'Returned', occurredOn: '2026-11-16' })
  expect(quantities(await erp.inventory.stockByLot(ctx, { itemId: med }))).toEqual({ Y: '10' })
  await expectLotsAddUp(erp, ctx, [med])
}

/** An invoice takes lot stock by FEFO, and voiding it puts the stock back into the same lots. */
async function documentFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala } = shop.locations
  const med = await lotItem(erp, ctx, 'MED-D', 'lot_expiry')
  const early = await receive(erp, ctx, kampala, {
    itemId: med,
    lot: 'EARLY',
    quantity: '3',
    cost: 700n,
    on: '2026-07-01',
    expiresOn: '2026-11-01',
  })
  const later = await receive(erp, ctx, kampala, {
    itemId: med,
    lot: 'LATER',
    quantity: '5',
    cost: 900n,
    on: '2026-07-02',
    expiresOn: '2027-03-01',
  })
  const start = await snapshot(erp, ctx, med)
  const invoice = await erp.documents.issueInvoice(ctx, {
    partyId: shop.customer,
    currency: 'UGX',
    occurredOn: '2026-09-02',
    idempotencyKey: 'inv-lots',
    lines: [
      {
        description: 'Medicine',
        itemId: med,
        quantity: '4',
        unitPrice: ugx(5_000n),
        taxCode: 'VAT18',
      },
    ],
  })
  const [sold] = await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: invoice.id })
  expect(sold?.lines.map((entry) => [entry.lotId, entry.quantity])).toEqual([
    [early.lotId, '-3'],
    [later.lotId, '-1'],
  ])
  await erp.documents.void(ctx, invoice.id, 'Customer cancelled the order', '2026-09-03')
  expect({ ...(await snapshot(erp, ctx, med)), moves: 0 }).toEqual({ ...start, moves: 0 })
  await expectLotsAddUp(erp, ctx, [med])
}

/** The two queries behind stock and expiry screens. */
async function queryFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { kampala, jinja } = shop.locations
  const med = await lotItem(erp, ctx, 'MED-Q', 'lot_expiry')
  const day = async (lot: string, quantity: string, expiresOn: string, locationId = kampala) =>
    receive(erp, ctx, locationId, {
      itemId: med,
      lot,
      quantity,
      cost: 500n,
      on: '2026-07-01',
      expiresOn,
    })
  await day('OLD', '2', '2026-08-30')
  await day('SOON', '3', '2026-09-10')
  await day('EDGE', '4', '2026-10-01')
  await day('FAR', '5', '2027-06-01')
  await day('JJA-SOON', '6', '2026-09-20', jinja)

  // Thirty days from the clock's 1 September reaches 1 October, inclusive; expired lots come first.
  const soon = await erp.inventory.expiringWithin(ctx, 30)
  expect(soon.map((entry) => [entry.code, entry.expired])).toEqual([
    ['OLD', true],
    ['SOON', false],
    ['JJA-SOON', false],
    ['EDGE', false],
  ])
  expect((await erp.inventory.expiringWithin(ctx, 29)).map((entry) => entry.code)).toEqual([
    'OLD',
    'SOON',
    'JJA-SOON',
  ])
  expect((await erp.inventory.expiringWithin(ctx, 30, jinja)).map((entry) => entry.code)).toEqual([
    'JJA-SOON',
  ])
  expect((await erp.inventory.expiringWithin(ctx, 0)).map((entry) => entry.code)).toEqual(['OLD'])
  expect((await erp.inventory.expiringWithin(ctx, 400)).map((entry) => entry.code)).toContain('FAR')

  // Emptied lots drop out of both.
  await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-29',
    lines: [{ itemId: med, quantity: '2', pick: 'fefo' }],
    idempotencyKey: 'q-empty-old',
  })
  expect((await erp.inventory.expiringWithin(ctx, 0)).map((entry) => entry.code)).toEqual([])

  const all = await erp.inventory.stockByLot(ctx, { itemId: med })
  expect(
    all.map((entry) => [entry.code, entry.locationId === kampala ? 'KLA' : 'JJA', entry.quantity]),
  ).toEqual(
    expect.arrayContaining([
      ['SOON', 'KLA', '3'],
      ['JJA-SOON', 'JJA', '6'],
    ]),
  )
  expect(all.every((entry) => entry.value.currency === 'UGX')).toBe(true)
  expect(await erp.inventory.stockByLot(ctx, { itemId: med, locationId: jinja })).toHaveLength(1)
  const [one] = await erp.inventory.stockByLot(ctx, { itemId: med, locationId: jinja })
  expect(await erp.inventory.stockByLot(ctx, { lotId: one?.lotId ?? '' })).toHaveLength(1)
}

/** A seeded random walk over every kind of move; the lots must always add up. */
function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function randomWalk(erp: InventoryErp, ctx: Ctx, shop: Shop, seed: number, steps: number) {
  const { kampala, jinja } = shop.locations
  const locations = [kampala, jinja]
  const fefo = await lotItem(erp, ctx, `RND-E-${seed}`, 'lot_expiry')
  const plain = await lotItem(erp, ctx, `RND-L-${seed}`, 'lot')
  const random = prng(seed)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T
  const expiryOf: Record<string, string> = {
    'LOT-1': '2026-08-20',
    'LOT-2': '2026-10-05',
    'LOT-3': '2026-10-05',
    'LOT-4': '2027-02-01',
  }
  const moves: string[] = []
  const accepted = new Set(['INSUFFICIENT_STOCK', 'LOT_EXPIRED', 'CONFLICT'])
  let done = 0
  for (let step = 0; step < steps; step += 1) {
    const itemId = pick([fefo, plain])
    const withExpiry = itemId === fefo
    const location = pick(locations)
    const quantity = pick(['1', '2', '3', '0.5', '7', '0.333333', '13'])
    const on = pick(['2026-07-15', '2026-08-25', '2026-09-01', '2026-09-20'])
    const key = `rnd-${seed}-${step}`
    const lotCode = pick(Object.keys(expiryOf))
    const expiresOn = withExpiry ? { expiresOn: expiryOf[lotCode] ?? '2027-01-01' } : {}
    const kind = pick(['receive', 'receive', 'issue', 'issue', 'transfer', 'count', 'reverse'])
    try {
      let move: { id: string } | undefined
      if (kind === 'receive') {
        move = await erp.inventory.receive(ctx, {
          locationId: location,
          occurredOn: on,
          lines: [
            {
              itemId,
              quantity,
              unitCost: ugx(BigInt(100 + Math.floor(random() * 900))),
              lot: lotCode,
              ...expiresOn,
            },
          ],
          idempotencyKey: key,
        })
      } else if (kind === 'issue') {
        const stock = await erp.inventory.stockByLot(ctx, { itemId, locationId: location })
        const named = stock.length > 0 && random() < 0.3 ? pick(stock) : undefined
        move = await erp.inventory.issue(ctx, {
          locationId: location,
          occurredOn: on,
          lines: [
            named === undefined
              ? { itemId, quantity, ...(random() < 0.3 ? { pick: 'fifo' as const } : {}) }
              : { itemId, lots: [{ lotId: named.lotId, quantity }], allowExpired: true },
          ],
          idempotencyKey: key,
        })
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
              lot: lotCode,
              unitCost: ugx(500n),
              ...expiresOn,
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
    await expectLotsAddUp(erp, ctx, [fefo, plain])
  }
  expect(done).toBeGreaterThan(steps / 4)
}

async function suite(
  db: TestDatabase,
  work: (erp: InventoryErp, ctx: Ctx, shop: Shop) => Promise<void>,
) {
  const { erp, ctx, shop } = await boot(db)
  try {
    await work(erp, ctx, shop)
  } finally {
    await db.close()
  }
}

/** Tills selling lot stock from the same item at once: none oversells, none is lost. */
async function contention(db: TestDatabase) {
  const { erp, ctx, shop } = await boot(db)
  try {
    const med = await lotItem(erp, ctx, 'MED-C', 'lot_expiry')
    const a = await receive(erp, ctx, shop.locations.kampala, {
      itemId: med,
      lot: 'A',
      quantity: '4',
      cost: 1_000n,
      on: '2026-07-01',
      expiresOn: '2026-12-01',
    })
    const b = await receive(erp, ctx, shop.locations.kampala, {
      itemId: med,
      lot: 'B',
      quantity: '6',
      cost: 1_000n,
      on: '2026-07-02',
      expiresOn: '2026-12-01',
    })
    const sell = (n: number) =>
      db.inTransaction((tx) =>
        erp.withTx(tx).inventory.issue(ctx, {
          locationId: shop.locations.kampala,
          occurredOn: TODAY,
          lines: [{ itemId: med, quantity: '3' }],
          idempotencyKey: `till-${n}`,
        }),
      )
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, n) => sell(n)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    for (const r of results.filter((entry) => entry.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'INSUFFICIENT_STOCK' })
    }
    expect(
      quantities(await erp.inventory.stockByLot(ctx, { itemId: med, includeEmpty: true })),
    ).toEqual({
      A: '0',
      B: '1',
    })
    // The same sale named lot by lot, twice at once, takes the stock once.
    const named = (n: number) =>
      db.inTransaction((tx) =>
        erp.withTx(tx).inventory.issue(ctx, {
          locationId: shop.locations.kampala,
          occurredOn: TODAY,
          lines: [{ itemId: med, lots: [{ lotId: b.lotId, quantity: '1' }] }],
          idempotencyKey: `named-${n}`,
        }),
      )
    const both = await Promise.allSettled([named(1), named(2)])
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    for (const r of both.filter((entry) => entry.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'INSUFFICIENT_STOCK' })
    }
    expect(a.lotId).not.toBe(b.lotId)
    await expectLotsAddUp(erp, ctx, [med])
  } finally {
    await db.close()
  }
}

describe('lots and expiry on sqlite', () => {
  it('sets tracking and asks receipts for lots', async () => {
    await suite(openSqlite(), trackingFlow)
  })
  it('picks by expiry or receipt and never picks expired lots', async () => {
    await suite(openSqlite(), pickingFlow)
  })
  it('transfers and counts lot by lot', async () => {
    await suite(openSqlite(), transferAndCountFlow)
  })
  it('reverses moves back into their lots', async () => {
    await suite(openSqlite(), reversalFlow)
  })
  it('moves lot stock with invoices', async () => {
    await suite(openSqlite(), documentFlow)
  })
  it('lists stock by lot and what expires soon', async () => {
    await suite(openSqlite(), queryFlow)
  })
  it('keeps lots adding up through a random sequence of moves', async () => {
    for (const seed of [7, 2026, 90210]) {
      await suite(openSqlite(), (erp, ctx, shop) => randomWalk(erp, ctx, shop, seed, 60))
    }
  }, 120_000)
  it('leaves items without lots exactly as before', async () => {
    await suite(openSqlite(), async (erp, ctx, shop) => {
      const move = await erp.inventory.receive(ctx, {
        locationId: shop.locations.kampala,
        lines: [{ itemId: shop.items.router, quantity: '2', unitCost: ugx(300_000n) }],
        idempotencyKey: 'plain-router',
      })
      expect(move.lines[0]?.lotId).toBeNull()
      expect(await erp.inventory.stockByLot(ctx)).toEqual([])
      expect(await erp.inventory.expiringWithin(ctx, 3650)).toEqual([])
    })
  })
})

describe.skipIf(engineUrls.postgres === undefined)('lots and expiry on postgres', () => {
  const open = () => {
    if (engineUrls.postgres === undefined) throw new Error('no postgres')
    return openPostgres(engineUrls.postgres)
  }
  it('runs every lot flow', async () => {
    for (const work of [
      trackingFlow,
      pickingFlow,
      transferAndCountFlow,
      reversalFlow,
      documentFlow,
      queryFlow,
    ]) {
      await suite(await open(), work)
    }
  }, 240_000)
  it('keeps lots adding up through a random sequence of moves', async () => {
    await suite(await open(), (erp, ctx, shop) => randomWalk(erp, ctx, shop, 2026, 40))
  }, 240_000)
  it('does not oversell under concurrent issues', async () => {
    await contention(await open())
  }, 120_000)
})

describe.skipIf(engineUrls.mysql === undefined)('lots and expiry on mysql', () => {
  const open = () => {
    if (engineUrls.mysql === undefined) throw new Error('no mysql')
    return openMysql(engineUrls.mysql)
  }
  it('runs every lot flow', async () => {
    for (const work of [
      trackingFlow,
      pickingFlow,
      transferAndCountFlow,
      reversalFlow,
      documentFlow,
      queryFlow,
    ]) {
      await suite(await open(), work)
    }
  }, 240_000)
  it('keeps lots adding up through a random sequence of moves', async () => {
    await suite(await open(), (erp, ctx, shop) => randomWalk(erp, ctx, shop, 2026, 40))
  }, 240_000)
  it('does not oversell under concurrent issues', async () => {
    await contention(await open())
  }, 120_000)
})
