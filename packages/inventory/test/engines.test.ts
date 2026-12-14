import { Money } from '@pimacore/core'
import { engineUrls, openMysql, openPostgres, type TestDatabase } from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { bootInventory, setUpShop, storeCtx } from './boot'
import { runStockFlow } from './flow'

async function flow(db: TestDatabase) {
  const { erp } = await bootInventory(db)
  try {
    const ctx = storeCtx()
    await runStockFlow(erp, ctx, await setUpShop(erp, ctx))
  } finally {
    await db.close()
  }
}

/**
 * Many tills sell the same item at once. Every sale either takes stock or is
 * refused for lack of it; none is lost, the shelf never goes negative, and
 * the stock value still matches the ledger.
 */
async function contention(db: TestDatabase) {
  const { erp } = await bootInventory(db)
  try {
    const ctx = storeCtx()
    const shop = await setUpShop(erp, ctx)
    await erp.inventory.receive(ctx, {
      locationId: shop.locations.kampala,
      occurredOn: '2026-07-01',
      lines: [{ itemId: shop.items.router, quantity: '10', unitCost: Money.of(300_000n, 'UGX') }],
      idempotencyKey: 'opening',
    })
    const sell = (n: number) =>
      db.inTransaction((tx) =>
        erp.withTx(tx).inventory.issue(ctx, {
          locationId: shop.locations.kampala,
          occurredOn: '2026-07-02',
          lines: [{ itemId: shop.items.router, quantity: '3' }],
          idempotencyKey: `till-${n}`,
        }),
      )
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, n) => sell(n)))
    const sold = results.filter((r) => r.status === 'fulfilled')
    const refused = results.filter((r) => r.status === 'rejected')
    expect(sold).toHaveLength(3)
    for (const r of refused)
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'INSUFFICIENT_STOCK' })
    const [item] = await erp.inventory.items(ctx, [shop.items.router])
    expect(item?.quantity).toBe('1')
    expect(item?.value.amount).toBe(300_000n)

    // The same request twice at once: one moves stock, the other is told to retry, and the retry replays.
    const twin = () =>
      db.inTransaction((tx) =>
        erp.withTx(tx).inventory.receive(ctx, {
          locationId: shop.locations.kampala,
          occurredOn: '2026-07-03',
          lines: [{ itemId: shop.items.cable, quantity: '305', unitCost: Money.of(1_850n, 'UGX') }],
          idempotencyKey: 'grn-cable-box',
        }),
      )
    const twins = await Promise.allSettled([twin(), twin()])
    const won = twins.filter((r) => r.status === 'fulfilled')
    expect(won.length).toBeGreaterThanOrEqual(1)
    for (const r of twins.filter((t) => t.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({
        code: 'RETRYABLE_CONFLICT',
        retryable: true,
      })
    }
    const again = await twin()
    expect(again.id).toBe(
      (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof twin>>>).value.id,
    )
    const [cable] = await erp.inventory.items(ctx, [shop.items.cable])
    expect(cable?.quantity).toBe('305')

    const verified = await erp.inventory.verify(ctx)
    expect(verified.issues).toEqual([])
  } finally {
    await db.close()
  }
}

describe.skipIf(engineUrls.postgres === undefined)('inventory on postgres', () => {
  it('runs the shop flow', async () => {
    if (engineUrls.postgres !== undefined) await flow(await openPostgres(engineUrls.postgres))
  }, 120_000)
  it('serialises tills selling the same stock', async () => {
    if (engineUrls.postgres !== undefined) await contention(await openPostgres(engineUrls.postgres))
  }, 120_000)
})

describe.skipIf(engineUrls.mysql === undefined)('inventory on mysql', () => {
  it('runs the shop flow', async () => {
    if (engineUrls.mysql !== undefined) await flow(await openMysql(engineUrls.mysql))
  }, 120_000)
  it('serialises tills selling the same stock', async () => {
    if (engineUrls.mysql !== undefined) await contention(await openMysql(engineUrls.mysql))
  }, 120_000)
})
