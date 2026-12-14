import { type Ctx, Money } from '@pimacore/core'
import { expect } from 'vitest'
import type { InventoryErp, Shop } from './boot'

const ugx = (amount: bigint) => Money.of(amount, 'UGX')

async function expectCode(work: Promise<unknown>, code: string): Promise<void> {
  await expect(work).rejects.toMatchObject({ code })
}

async function stockValue(erp: InventoryErp, ctx: Ctx, itemId: string) {
  const [item] = await erp.inventory.items(ctx, [itemId])
  if (item === undefined) throw new Error(`item ${itemId} not tracked`)
  return { quantity: item.quantity, value: item.value.amount, average: item.averageCost.amount }
}

async function level(
  erp: InventoryErp,
  ctx: Ctx,
  itemId: string,
  locationId: string,
): Promise<string> {
  const [row] = await erp.inventory.levels(ctx, { itemId, locationId })
  return row?.quantity ?? '0'
}

async function balance(erp: InventoryErp, ctx: Ctx, accountId: string): Promise<bigint> {
  return BigInt((await erp.ledger.balanceAsOf(ctx, accountId, '2026-12-31', 'UGX')).amount)
}

/** The whole life of stock in a small shop, checked against the ledger at every step. */
export async function runStockFlow(erp: InventoryErp, ctx: Ctx, shop: Shop): Promise<void> {
  const { router, cable } = shop.items
  const { kampala, jinja } = shop.locations

  // Two deliveries at different prices: the average moves.
  const first = await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-02',
    reference: 'GRN 0412',
    lines: [{ itemId: router, quantity: '10', unitCost: ugx(300_000n) }],
    idempotencyKey: 'grn-0412',
  })
  expect(first.lines[0]?.value.amount).toBe(3_000_000n)
  expect(first.journalId).not.toBeNull()
  await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-09',
    lines: [{ itemId: router, quantity: '5', unitCost: ugx(330_000n) }],
    idempotencyKey: 'grn-0419',
  })
  expect(await stockValue(erp, ctx, router)).toEqual({
    quantity: '15',
    value: 4_650_000n,
    average: 310_000n,
  })
  expect(await balance(erp, ctx, shop.accounts.inventory)).toBe(4_650_000n)
  expect(await balance(erp, ctx, shop.accounts.purchases)).toBe(-4_650_000n)

  // A replay returns the same move; the same key with another request is refused.
  const replay = await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-02',
    reference: 'GRN 0412',
    lines: [{ itemId: router, quantity: '10', unitCost: ugx(300_000n) }],
    idempotencyKey: 'grn-0412',
  })
  expect(replay.id).toBe(first.id)
  await expectCode(
    erp.inventory.receive(ctx, {
      locationId: kampala,
      lines: [{ itemId: router, quantity: '11', unitCost: ugx(300_000n) }],
      idempotencyKey: 'grn-0412',
    }),
    'IDEMPOTENCY_CONFLICT',
  )

  // Issued at the average; moved to Jinja at no change in value.
  const issued = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-10',
    reference: 'Install at Lakeside Ridge',
    lines: [{ itemId: router, quantity: '4' }],
    idempotencyKey: 'issue-lakeside',
  })
  expect(issued.lines[0]?.value.amount).toBe(-1_240_000n)
  expect(await balance(erp, ctx, shop.accounts.cogs)).toBe(1_240_000n)
  const transfer = await erp.inventory.transfer(ctx, {
    fromLocationId: kampala,
    toLocationId: jinja,
    occurredOn: '2026-07-11',
    lines: [{ itemId: router, quantity: '3' }],
    idempotencyKey: 'transfer-jinja-1',
  })
  expect(transfer.journalId).toBeNull()
  expect(await level(erp, ctx, router, kampala)).toBe('8')
  expect(await level(erp, ctx, router, jinja)).toBe('3')
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: router, quantity: '9' }],
      idempotencyKey: 'too-many',
    }),
    'INSUFFICIENT_STOCK',
  )

  // The count finds one router missing in Kampala: a loss at average cost.
  const count = await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-31',
    reference: 'July count',
    lines: [{ itemId: router, counted: '7' }],
    idempotencyKey: 'count-2026-07-kla',
  })
  expect(count.lines.map((line) => [line.quantity, line.value.amount])).toEqual([['-1', -310_000n]])
  expect(await balance(erp, ctx, shop.accounts.adjust)).toBe(310_000n)

  // Cable by the metre: exact fractional quantities, rounding half-up in UGX.
  await erp.inventory.receive(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-03',
    lines: [{ itemId: cable, quantity: '152.5', unitCost: ugx(1_850n) }],
    idempotencyKey: 'grn-cable',
  })
  const offcut = await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-07-12',
    lines: [{ itemId: cable, quantity: '0.333' }],
    idempotencyKey: 'cable-offcut',
  })
  expect(offcut.lines[0]?.value.amount).toBe(-616n)
  expect((await stockValue(erp, ctx, cable)).quantity).toBe('152.167')
  await expectCode(
    erp.inventory.issue(ctx, {
      locationId: kampala,
      lines: [{ itemId: cable, quantity: '0.0000001' }],
      idempotencyKey: 'too-fine',
    }),
    'INVALID_INPUT',
  )

  // An invoice for routers and support: stock leaves Kampala and cost of sales is booked.
  const before = await stockValue(erp, ctx, router)
  const invoice = await erp.documents.issueInvoice(ctx, {
    partyId: shop.customer,
    currency: 'UGX',
    occurredOn: '2026-08-04',
    idempotencyKey: 'inv-mengo-routers',
    lines: [
      {
        description: 'MikroTik hAP ax² router',
        itemId: router,
        quantity: '2',
        unitPrice: ugx(450_000n),
        taxCode: 'VAT18',
      },
      {
        description: 'Installation and configuration',
        itemId: shop.items.support,
        quantity: '3',
        unitPrice: ugx(150_000n),
        taxCode: 'VAT18',
      },
    ],
  })
  const [sold] = await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: invoice.id })
  expect(sold?.kind).toBe('issue')
  expect(sold?.lines.map((line) => line.quantity)).toEqual(['-2'])
  const averageCost = before.average
  expect(sold?.lines[0]?.value.amount).toBe(-2n * averageCost)
  expect(await level(erp, ctx, router, kampala)).toBe('5')

  // Voiding it returns the stock at the value it left with.
  await erp.documents.void(ctx, invoice.id, 'Customer cancelled the order', '2026-08-05')
  const afterVoid = await stockValue(erp, ctx, router)
  expect(afterVoid.quantity).toBe(before.quantity)
  expect(afterVoid.value).toBe(before.value)
  const reversals = (
    await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: invoice.id })
  ).filter((move) => move.kind === 'reversal')
  expect(reversals).toHaveLength(1)
  expect(reversals[0]?.occurredOn).toBe('2026-08-05')

  // A supplier bill for routers receives them, moving the cost from purchases into stock.
  const purchasesBefore = await balance(erp, ctx, shop.accounts.purchases)
  const bill = await erp.documents.issue(ctx, 'bill', {
    partyId: shop.supplier,
    currency: 'UGX',
    occurredOn: '2026-08-10',
    idempotencyKey: 'bill-kct-5521',
    lines: [
      {
        description: 'MikroTik hAP ax² router',
        itemId: router,
        quantity: '6',
        unitPrice: ugx(320_000n),
        taxCode: 'VAT18',
      },
    ],
  })
  const [received] = await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: bill.id })
  expect(received?.lines[0]?.value.amount).toBe(1_920_000n)
  // The bill debited purchases 1,920,000; the receipt credited it back into stock.
  expect(await balance(erp, ctx, shop.accounts.purchases)).toBe(purchasesBefore)

  // Reverse a manual move: the cable offcut comes back at its value.
  const cableBefore = await stockValue(erp, ctx, cable)
  await erp.inventory.reverse(ctx, offcut.id, {
    reason: 'Offcut was returned to the store',
    occurredOn: '2026-07-13',
  })
  const cableAfter = await stockValue(erp, ctx, cable)
  expect(cableAfter.value - cableBefore.value).toBe(616n)
  await expectCode(
    erp.inventory.reverse(ctx, offcut.id, { reason: 'again', idempotencyKey: 'second-try' }),
    'CONFLICT',
  )

  // A count finding stock of an item with none needs a cost.
  await erp.inventory.issue(ctx, {
    locationId: jinja,
    occurredOn: '2026-08-20',
    lines: [{ itemId: router, quantity: '3' }],
    idempotencyKey: 'jinja-clearance',
  })
  await erp.inventory.issue(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-20',
    lines: [{ itemId: router, quantity: '13' }],
    idempotencyKey: 'kampala-clearance',
  })
  expect(await stockValue(erp, ctx, router)).toEqual({ quantity: '0', value: 0n, average: 0n })
  await expectCode(
    erp.inventory.count(ctx, {
      locationId: kampala,
      lines: [{ itemId: router, counted: '1' }],
      idempotencyKey: 'found-no-cost',
    }),
    'INVALID_INPUT',
  )
  await erp.inventory.count(ctx, {
    locationId: kampala,
    occurredOn: '2026-08-31',
    lines: [{ itemId: router, counted: '1', unitCost: ugx(300_000n) }],
    idempotencyKey: 'found-with-cost',
  })
  expect(await stockValue(erp, ctx, router)).toEqual({
    quantity: '1',
    value: 300_000n,
    average: 300_000n,
  })

  // A closed month refuses stock moves dated inside it.
  const [july] = (await erp.ledger.listPeriods(ctx)).filter(
    (period) => period.startsOn === '2026-07-01',
  )
  if (july === undefined) throw new Error('no second-half period')
  const verified = await erp.inventory.verify(ctx)
  expect(verified.issues).toEqual([])
  expect(verified.valid).toBe(true)
  expect((await erp.ledger.verify(ctx)).valid).toBe(true)
  const [january] = (await erp.ledger.listPeriods(ctx)).filter(
    (period) => period.startsOn === '2026-01-01',
  )
  if (january === undefined) throw new Error('no first-half period')
  await erp.ledger.closePeriod(ctx, january.id)
  await expectCode(
    erp.inventory.receive(ctx, {
      locationId: kampala,
      occurredOn: '2026-06-30',
      lines: [{ itemId: cable, quantity: '1', unitCost: ugx(1_850n) }],
      idempotencyKey: 'backdated',
    }),
    'PERIOD_CLOSED',
  )
}
