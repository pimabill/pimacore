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

  it('keeps stock of goods only, never of a service', async () => {
    const { erp, db } = await bootInventory()
    try {
      const ctx = storeCtx()
      const shop = await setUpShop(erp, ctx)
      await expect(erp.inventory.track(ctx, shop.items.support)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        details: { itemId: shop.items.support, kind: 'service' },
      })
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

describe('typed operations', () => {
  it('describes every public inventory operation for typed clients', async () => {
    type Ops = import('../src/index').InventoryOperations
    const names: (keyof Ops)[] = [
      'inventory.location.create',
      'inventory.location.list',
      'inventory.item.track',
      'inventory.item.set_tracking',
      'inventory.item.list',
      'inventory.stock.receive',
      'inventory.stock.issue',
      'inventory.stock.transfer',
      'inventory.stock.count',
      'inventory.stock.levels',
      'inventory.stock.by_lot',
      'inventory.stock.expiring',
      'inventory.move.reverse',
      'inventory.move.list',
      'inventory.move.get',
      'inventory.shortfall.list',
      'inventory.shortfall.write_off',
      'inventory.verify',
    ]
    const { erp, db } = await bootInventory()
    try {
      const described = erp
        .describe()
        .operations.filter((op) => op.module === 'inventory')
        .map((op) => op.name)
        .sort()
      expect(described).toEqual([...names].sort())
    } finally {
      await db.close()
    }
  })
})
