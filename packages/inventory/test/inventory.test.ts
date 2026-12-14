import { describe, expect, it } from 'vitest'
import { fromMicro, toMicro } from '../src/quantity'
import { bootInventory, setUpShop, storeCtx } from './boot'
import { runStockFlow } from './flow'

describe('quantities', () => {
  it('are exact to six decimal places', () => {
    expect(toMicro('152.5')).toBe(152_500_000n)
    expect(toMicro('0.000001')).toBe(1n)
    expect(toMicro('3.1400')).toBe(3_140_000n)
    expect(fromMicro(152_167_000n)).toBe('152.167')
    expect(fromMicro(0n)).toBe('0')
    expect(() => toMicro('0.0000001')).toThrow(/decimal places/)
  })
})

describe('inventory on sqlite', () => {
  it('keeps stock, cost and the ledger in step through a shop’s month', async () => {
    const { erp, db } = await bootInventory()
    try {
      const ctx = storeCtx()
      await runStockFlow(erp, ctx, await setUpShop(erp, ctx))
    } finally {
      await db.close()
    }
  })

  it('refuses stock moves to people without the permission', async () => {
    const { erp, db } = await bootInventory()
    try {
      const ctx = storeCtx()
      const shop = await setUpShop(erp, ctx)
      const clerk = storeCtx('u_clerk', ['inventory.read', 'inventory.write'])
      await expect(
        erp.inventory.count(clerk, {
          locationId: shop.locations.kampala,
          lines: [{ itemId: shop.items.router, counted: '0' }],
          idempotencyKey: 'c',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      const viewer = storeCtx('u_viewer', ['inventory.read'])
      await expect(
        erp.inventory.transfer(viewer, {
          fromLocationId: shop.locations.kampala,
          toLocationId: shop.locations.jinja,
          lines: [{ itemId: shop.items.router, quantity: '1' }],
          idempotencyKey: 't',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    } finally {
      await db.close()
    }
  })

  it('leaves untracked items and other document types alone', async () => {
    const { erp, db } = await bootInventory()
    try {
      const ctx = storeCtx()
      const shop = await setUpShop(erp, ctx)
      const { Money } = await import('@pimacore/core')
      const invoice = await erp.documents.issueInvoice(ctx, {
        partyId: shop.customer,
        currency: 'UGX',
        occurredOn: '2026-07-20',
        idempotencyKey: 'support-only',
        lines: [
          {
            description: 'Support',
            itemId: shop.items.support,
            quantity: '2',
            unitPrice: Money.of(150_000n, 'UGX'),
            taxCode: 'VAT18',
          },
        ],
      })
      expect(
        await erp.inventory.moves(ctx, { sourceType: 'document', sourceId: invoice.id }),
      ).toEqual([])
    } finally {
      await db.close()
    }
  })
})
