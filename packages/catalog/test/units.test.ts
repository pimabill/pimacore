import { Money } from '@pimacore/core'
import {
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { convertToBase, normalizeFactor } from '../src/units'
import { bootCatalog, catalogCtx } from './boot'

const here = { itemId: 'i', unit: 'bag', baseUnit: 'kg' }
const convert = (quantity: string, factor: string) => convertToBase(quantity, factor, here)

describe('exact unit conversion', () => {
  it('multiplies exactly, with no floating point', () => {
    expect(convert('2', '50')).toBe('100')
    expect(convert('0.5', '50')).toBe('25')
    expect(convert('1.25', '50')).toBe('62.5')
    expect(convert('0', '50')).toBe('0')
    expect(convert('3', '1')).toBe('3')
    // 0.1 × 3 is 0.30000000000000004 in floating point.
    expect(convert('3', '0.1')).toBe('0.3')
    expect(convert('2.50', '1.0')).toBe('2.5')
  })

  it('handles factors below one', () => {
    expect(convert('1500', '0.001')).toBe('1.5')
    expect(convert('1', '0.001')).toBe('0.001')
    expect(convert('0.5', '0.001')).toBe('0.0005')
    expect(convert('7', '0.000001')).toBe('0.000007')
  })

  it('handles large factors and quantities', () => {
    expect(convert('123', '1000000000')).toBe('123000000000')
    expect(convert('1', '999999999999')).toBe('999999999999')
    expect(convert('1000000', '0.333333333')).toBe('333333.333')
    expect(convert('9007199254', '1')).toBe('9007199254')
  })

  it('accepts a result exact in micro units even when the inputs are finer', () => {
    expect(convert('0.0000005', '2')).toBe('0.000001')
    expect(convert('0.0000025', '0.4')).toBe('0.000001')
  })

  it('refuses a result that is not exact in micro units', () => {
    for (const [quantity, factor] of [
      ['1', '0.333333333'],
      ['0.0000005', '1'],
      ['0.5', '0.000001'],
      ['1', '0.0000001'],
    ] as const) {
      expect(() => convert(quantity, factor)).toThrow(
        expect.objectContaining({ code: 'QUANTITY_PRECISION' }),
      )
    }
  })

  it('refuses a result too large to keep', () => {
    expect(() => convert('9000000', '999999999999')).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('refuses malformed quantities and factors', () => {
    expect(() => convert('1e3', '2')).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() => convert('-1', '2')).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() => normalizeFactor('0')).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() => normalizeFactor('0.0')).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() => normalizeFactor('0.0000000001')).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
    expect(() => normalizeFactor('1000000000000')).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('writes factors in their shortest exact form', () => {
    expect(normalizeFactor('050.500')).toBe('50.5')
    expect(normalizeFactor('50.000')).toBe('50')
    expect(normalizeFactor('0.0010')).toBe('0.001')
    expect(normalizeFactor('0.50')).toBe('0.5')
  })
})

async function unitsFlow(db: TestDatabase): Promise<void> {
  const { catalog, erp } = await bootCatalog(db)
  try {
    const ctx = catalogCtx()
    const sugar = await catalog.create(ctx, {
      code: 'SUGAR',
      name: 'Sugar',
      unit: 'kg',
      unitPrice: Money.of(4_500n, 'UGX'),
    })

    // The base unit works with no definition, and counts to six places.
    expect(await catalog.toBase(ctx, sugar.id, '2.5', 'kg')).toBe('2.5')
    await expect(catalog.toBase(ctx, sugar.id, '0.0000001', 'kg')).rejects.toMatchObject({
      code: 'QUANTITY_PRECISION',
    })
    await expect(catalog.toBase(ctx, sugar.id, '1', 'bag')).rejects.toMatchObject({
      code: 'UNIT_UNKNOWN',
    })

    const bag = await catalog.defineItemUnit(ctx, sugar.id, { unit: 'bag', factor: '50' })
    expect(bag).toEqual({ itemId: sugar.id, unit: 'bag', factor: '50' })
    await catalog.defineItemUnit(ctx, sugar.id, { unit: 'g', factor: '0.001' })
    expect(await catalog.toBase(ctx, sugar.id, '3', 'bag')).toBe('150')
    expect(await catalog.toBase(ctx, sugar.id, '1500', 'g')).toBe('1.5')
    await expect(catalog.toBase(ctx, sugar.id, '0.0005', 'g')).rejects.toMatchObject({
      code: 'QUANTITY_PRECISION',
      fix: expect.stringContaining('Round'),
    })
    expect((await catalog.listItemUnits(ctx, sugar.id)).map((u) => u.unit)).toEqual(['bag', 'g'])

    // Defining again with the same factor changes nothing, and writes no audit entry.
    const before = (await erp.audit.timeline(ctx, 'item', sugar.id)).length
    expect(await catalog.defineItemUnit(ctx, sugar.id, { unit: 'bag', factor: '50.0' })).toEqual(
      bag,
    )
    expect((await erp.audit.timeline(ctx, 'item', sugar.id)).length).toBe(before)

    // An unused unit may change its factor; the change is audited.
    const changed = await catalog.defineItemUnit(ctx, sugar.id, { unit: 'bag', factor: '25' })
    expect(changed.factor).toBe('25')
    expect(await catalog.toBase(ctx, sugar.id, '2', 'bag')).toBe('50')
    const trail = await erp.audit.timeline(ctx, 'item', sugar.id)
    expect(trail.map((e) => e.action)).toEqual([
      'item.created',
      'item.unit.defined',
      'item.unit.defined',
      'item.unit.changed',
    ])
    expect(trail.at(-1)?.changes.factor).toMatchObject({ from: '50', to: '25' })

    // The base unit cannot be defined; bad factors are refused.
    await expect(
      catalog.defineItemUnit(ctx, sugar.id, { unit: 'kg', factor: '1' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    for (const factor of ['0', '-5', '1e3', 'abc']) {
      await expect(
        catalog.defineItemUnit(ctx, sugar.id, { unit: 'sack', factor }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    await expect(
      catalog.defineItemUnit(ctx, 'missing', { unit: 'sack', factor: '5' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // The base unit cannot change under existing factors.
    await expect(catalog.update(ctx, sugar.id, { unit: 'lb' })).rejects.toMatchObject({
      code: 'CONFLICT',
    })

    // Removing: audited, repeatable, and the unit is then unknown.
    expect(await catalog.removeItemUnit(ctx, sugar.id, 'g')).toEqual({ removed: true })
    expect(await catalog.removeItemUnit(ctx, sugar.id, 'g')).toEqual({ removed: false })
    expect((await erp.audit.timeline(ctx, 'item', sugar.id)).at(-1)?.action).toBe(
      'item.unit.removed',
    )
    await expect(catalog.toBase(ctx, sugar.id, '1', 'g')).rejects.toMatchObject({
      code: 'UNIT_UNKNOWN',
    })

    // Permissions, and tenants do not see each other's units.
    const reader = catalogCtx('t_conf', ['catalog.read'])
    await expect(
      catalog.defineItemUnit(reader, sugar.id, { unit: 'sack', factor: '5' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(catalog.removeItemUnit(reader, sugar.id, 'bag')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    expect(await catalog.toBase(reader, sugar.id, '1', 'bag')).toBe('25')
    await expect(catalog.toBase(catalogCtx('t_other'), sugar.id, '1', 'bag')).rejects.toMatchObject(
      { code: 'NOT_FOUND' },
    )

    // With no unit defined, the base unit can change as before.
    await catalog.removeItemUnit(ctx, sugar.id, 'bag')
    expect((await catalog.update(ctx, sugar.id, { unit: 'lb' })).unit).toBe('lb')
    expect(await erp.audit.verify(ctx)).toMatchObject({ valid: true })
  } finally {
    await db.close()
  }
}

describe('item units on sqlite', () => {
  it('defines, converts and removes units', async () => {
    await unitsFlow(openSqlite())
  })
})

describe.skipIf(engineUrls.postgres === undefined)('item units on postgres', () => {
  it('defines, converts and removes units', async () => {
    if (engineUrls.postgres !== undefined) await unitsFlow(await openPostgres(engineUrls.postgres))
  }, 120_000)
})

describe.skipIf(engineUrls.mysql === undefined)('item units on mysql', () => {
  it('defines, converts and removes units', async () => {
    if (engineUrls.mysql !== undefined) await unitsFlow(await openMysql(engineUrls.mysql))
  }, 120_000)
})
