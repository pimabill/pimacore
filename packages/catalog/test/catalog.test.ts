import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { bootCatalog, catalogCtx } from './boot'

describe('catalog service', () => {
  it('creates, gets and lists items with exact money', async () => {
    const booted = await bootCatalog()
    expect(booted).not.toBeNull()
    const { catalog, erp } = booted
    const ctx = catalogCtx()

    const consult = await catalog.create(ctx, {
      code: 'CONSULT',
      name: 'Consulting hour',
      unit: 'hour',
      unitPrice: Money.fromDecimal('150.00', 'USD'),
      taxCode: 'VAT18',
      active: true,
    })
    expect(consult.unitPrice.amount).toBe(15000n)
    expect(consult.unitPrice.currency).toBe('USD')
    expect(consult.taxCode).toBe('VAT18')

    const fetched = await catalog.get(ctx, consult.id)
    expect(fetched.unitPrice.equals(consult.unitPrice)).toBe(true)
    const list = await catalog.list(ctx)
    expect(list.map((i) => i.code)).toEqual(['CONSULT'])
    expect(await erp.audit.verify(ctx)).toMatchObject({ valid: true })
  })

  it('tells goods from services', async () => {
    const booted = await bootCatalog()
    expect(booted).not.toBeNull()
    const { catalog } = booted
    const ctx = catalogCtx()
    const kit = await catalog.create(ctx, {
      code: 'KIT',
      name: 'Starter kit',
      unit: 'kit',
      unitPrice: Money.of(95_000n, 'UGX'),
    })
    expect(kit.kind).toBe('goods')
    const hour = await catalog.create(ctx, {
      code: 'HOUR',
      name: 'Engineering hour',
      unit: 'hour',
      unitPrice: Money.of(150_000n, 'UGX'),
      kind: 'service',
    })
    expect(hour.kind).toBe('service')
    expect((await catalog.list(ctx, { kind: 'goods' })).map((i) => i.code)).toEqual(['KIT'])
    expect((await catalog.list(ctx, { kind: 'service' })).map((i) => i.code)).toEqual(['HOUR'])
    expect((await catalog.update(ctx, kit.id, { kind: 'service' })).kind).toBe('service')
    await expect(
      catalog.create(ctx, {
        code: 'BAD',
        name: 'Bad',
        unit: 'ea',
        unitPrice: Money.of(1n, 'UGX'),
        kind: 'thing' as 'goods',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('rejects duplicate codes, missing items and permissionless actors', async () => {
    const booted = await bootCatalog()
    expect(booted).not.toBeNull()
    const { catalog } = booted
    const ctx = catalogCtx()
    const input = {
      code: 'X',
      name: 'X item',
      unit: 'ea',
      unitPrice: Money.of(100n, 'UGX'),
      taxCode: null,
      active: true,
    }
    await catalog.create(ctx, input)
    await expect(catalog.create(ctx, input)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(catalog.get(ctx, 'missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      catalog.create(catalogCtx('t_conf', []), { ...input, code: 'Y' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      catalog.create(ctx, { ...input, code: 'Z', unitPrice: Money.of(-1n, 'UGX') }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect((await catalog.list(catalogCtx('t_other'))).length).toBe(0)
  })
})
