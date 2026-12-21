import { Money } from '@pimacore/core'
import {
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { type Bakery, bakeryCtx, bootMfg, type MfgErp, setUpBakery } from './boot'

type Scenario = (erp: MfgErp, bakery: Bakery, db: TestDatabase) => Promise<void>

const ctx = bakeryCtx()

const need = async (erp: MfgErp, itemId: string, quantity: string) =>
  (await erp.manufacturing.explodeBom(ctx, itemId, quantity)).components.map((c) => [
    c.itemId,
    c.quantity,
  ])

const scenarios: Record<string, Scenario> = {
  'explodes a single-level recipe with exact scrap': async (erp, b) => {
    // 5 kg of flour makes 10 loaves, plus 2.5% allowed for waste.
    await erp.manufacturing.createBom(ctx, {
      itemId: b.loaf,
      outputQuantity: '10',
      lines: [
        { componentItemId: b.flour, quantity: '5', scrapPercent: '2.5' },
        { componentItemId: b.yeast, quantity: '0.1' },
      ],
      activate: true,
    })
    expect(await need(erp, b.loaf, '25')).toEqual(
      [
        [b.flour, '12.8125'],
        [b.yeast, '0.25'],
      ].sort(([a], [c]) => String(a).localeCompare(String(c))),
    )
    const result = await erp.manufacturing.explodeBom(ctx, b.loaf, '25')
    expect(result.quantity).toBe('25')
    // A decimal that binary floats cannot hold: 0.1 × 1.1 × 3 must be 0.33 exactly.
    await erp.manufacturing.createBom(ctx, {
      itemId: b.box,
      lines: [{ componentItemId: b.water, quantity: '0.1', scrapPercent: '10' }],
      activate: true,
    })
    expect(await need(erp, b.box, '3')).toEqual([[b.water, '0.33']])
  },

  'rounds a need up once, at the end': async (erp, b) => {
    await erp.manufacturing.createBom(ctx, {
      itemId: b.loaf,
      outputQuantity: '3',
      lines: [{ componentItemId: b.flour, quantity: '1' }],
      activate: true,
    })
    expect(await need(erp, b.loaf, '1')).toEqual([[b.flour, '0.333334']])
    // Three runs add up to exactly one kilo, not three rounded thirds.
    expect(await need(erp, b.loaf, '3')).toEqual([[b.flour, '1']])
  },

  'expands sub-assemblies and adds up a component used at two levels': async (erp, b) => {
    // 4 kg of dough = 2 kg flour + 1 litre water, with 10% scrap on the flour.
    await erp.manufacturing.createBom(ctx, {
      itemId: b.dough,
      outputQuantity: '4',
      lines: [
        { componentItemId: b.flour, quantity: '2', scrapPercent: '10' },
        { componentItemId: b.water, quantity: '1' },
      ],
      activate: true,
    })
    // 1 loaf = 0.5 kg dough (scrap 20%) + 0.05 kg flour + 1 box.
    await erp.manufacturing.createBom(ctx, {
      itemId: b.loaf,
      lines: [
        { componentItemId: b.dough, quantity: '0.5', scrapPercent: '20' },
        { componentItemId: b.flour, quantity: '0.05' },
        { componentItemId: b.box, quantity: '1' },
      ],
      activate: true,
    })
    // 20 loaves: dough 12 kg → flour 6 × 1.1 = 6.6, water 3; plus flour 1.
    expect(await need(erp, b.loaf, '20')).toEqual(
      [
        [b.box, '20'],
        [b.flour, '7.6'],
        [b.water, '3'],
      ].sort(([a], [c]) => String(a).localeCompare(String(c))),
    )
    // Sub-assemblies are never listed themselves.
    expect((await need(erp, b.loaf, '1')).map(([id]) => id)).not.toContain(b.dough)
    // An inactive version of the sub-assembly changes nothing.
    await erp.manufacturing.createBom(ctx, {
      itemId: b.dough,
      lines: [{ componentItemId: b.flour, quantity: '99' }],
    })
    expect(await need(erp, b.loaf, '20')).toContainEqual([b.flour, '7.6'])
  },

  'converts a line in any defined unit and refuses an inexact one': async (erp, b) => {
    const bom = await erp.manufacturing.createBom(ctx, {
      itemId: b.loaf,
      lines: [
        { componentItemId: b.flour, quantity: '0.5', unit: 'bag' },
        { componentItemId: b.flour, quantity: '250', unit: 'g' },
        { componentItemId: b.yeast, quantity: '3' },
      ],
      activate: true,
    })
    expect(bom.lines.map((l) => [l.quantity, l.unit, l.baseQuantity])).toEqual([
      ['0.5', 'bag', '25'],
      ['250', 'g', '0.25'],
      ['3', null, '3'],
    ])
    expect(await need(erp, b.loaf, '2')).toContainEqual([b.flour, '50.5'])
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.box,
        lines: [{ componentItemId: b.flour, quantity: '0.0001', unit: 'g' }],
      }),
    ).rejects.toMatchObject({ code: 'QUANTITY_PRECISION' })
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.box,
        lines: [{ componentItemId: b.flour, quantity: '1', unit: 'sack' }],
      }),
    ).rejects.toMatchObject({ code: 'UNIT_UNKNOWN' })
  },

  'refuses a cycle at depth 1': async (erp, b) => {
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.dough,
        lines: [{ componentItemId: b.dough, quantity: '1' }],
      }),
    ).rejects.toMatchObject({ code: 'BOM_CYCLE' })
    await erp.manufacturing.createBom(ctx, {
      itemId: b.loaf,
      lines: [{ componentItemId: b.dough, quantity: '1' }],
      activate: true,
    })
    const refused = erp.manufacturing.createBom(ctx, {
      itemId: b.dough,
      lines: [{ componentItemId: b.loaf, quantity: '1' }],
      activate: true,
    })
    await expect(refused).rejects.toMatchObject({
      code: 'BOM_CYCLE',
      fix: expect.stringContaining('DOUGH'),
    })
    await expect(refused).rejects.toThrow(/DOUGH → LOAF → DOUGH/)
    expect(await erp.manufacturing.boms(ctx, { itemId: b.dough })).toEqual([])
  },

  'refuses a cycle at depth 3, on create and on activate': async (erp, b) => {
    // loaf → dough → flour → water
    await erp.manufacturing.createBom(ctx, {
      itemId: b.loaf,
      lines: [{ componentItemId: b.dough, quantity: '1' }],
      activate: true,
    })
    await erp.manufacturing.createBom(ctx, {
      itemId: b.dough,
      lines: [{ componentItemId: b.flour, quantity: '1' }],
      activate: true,
    })
    await erp.manufacturing.createBom(ctx, {
      itemId: b.flour,
      lines: [{ componentItemId: b.water, quantity: '1' }],
      activate: true,
    })
    // water → loaf would close the loop through three levels.
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.water,
        lines: [{ componentItemId: b.loaf, quantity: '1' }],
      }),
    ).rejects.toMatchObject({ code: 'BOM_CYCLE' })

    // A version that was fine when saved, but would close a loop by the time it is activated.
    const yeastUsesBox = await erp.manufacturing.createBom(ctx, {
      itemId: b.yeast,
      lines: [{ componentItemId: b.box, quantity: '1' }],
    })
    await erp.manufacturing.createBom(ctx, {
      itemId: b.box,
      lines: [{ componentItemId: b.yeast, quantity: '1' }],
      activate: true,
    })
    await expect(erp.manufacturing.activateBom(ctx, yeastUsesBox.id)).rejects.toMatchObject({
      code: 'BOM_CYCLE',
    })
    expect((await erp.manufacturing.getBom(ctx, yeastUsesBox.id)).active).toBe(false)
  },

  'explodes a deep recipe that reuses sub-assemblies at once': async (erp, b) => {
    // 25 levels, each making one unit from two of the level below: 2^25 units of flour at the bottom.
    let below = b.flour
    let top = b.flour
    for (let level = 1; level <= 25; level++) {
      top = (
        await erp.catalog.create(ctx, {
          code: `LEVEL-${level}`,
          name: `Level ${level}`,
          unit: 'unit',
          unitPrice: Money.of(1_000n, 'UGX'),
          kind: 'goods',
        })
      ).id
      await erp.manufacturing.createBom(ctx, {
        itemId: top,
        lines: [
          { componentItemId: below, quantity: '1' },
          { componentItemId: below, quantity: '1' },
        ],
        activate: true,
      })
      below = top
    }
    const started = performance.now()
    const result = await erp.manufacturing.explodeBom(ctx, top, '3')
    expect(performance.now() - started).toBeLessThan(500)
    expect(result.components).toEqual([{ itemId: b.flour, quantity: String(3 * 2 ** 25) }])
  },

  'keeps one active version per item': async (erp, b) => {
    const lines = [{ componentItemId: b.flour, quantity: '1' }]
    const v1 = await erp.manufacturing.createBom(ctx, { itemId: b.loaf, lines, activate: true })
    const v2 = await erp.manufacturing.createBom(ctx, { itemId: b.loaf, lines })
    expect([v1.version, v2.version, v1.active, v2.active]).toEqual([1, 2, true, false])
    const activated = await erp.manufacturing.activateBom(ctx, v2.id)
    expect(activated.active).toBe(true)
    const v3 = await erp.manufacturing.createBom(ctx, { itemId: b.loaf, lines, activate: true })
    expect(v3.version).toBe(3)
    const all = await erp.manufacturing.boms(ctx, { itemId: b.loaf })
    expect(all.map((x) => [x.version, x.active])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ])
    expect(await erp.manufacturing.boms(ctx, { activeOnly: true })).toHaveLength(1)
    // Another item has its own active version.
    await erp.manufacturing.createBom(ctx, { itemId: b.box, lines, activate: true })
    expect(await erp.manufacturing.boms(ctx, { activeOnly: true })).toHaveLength(2)
    // Going back to an old version is a new activation; the recipe it holds is unchanged.
    await erp.manufacturing.activateBom(ctx, v1.id)
    expect(
      (await erp.manufacturing.boms(ctx, { itemId: b.loaf, activeOnly: true })).map(
        (x) => x.version,
      ),
    ).toEqual([1])
  },

  'refuses services, missing recipes and bad input': async (erp, b) => {
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.loaf,
        lines: [{ componentItemId: b.delivery, quantity: '1' }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.delivery,
        lines: [{ componentItemId: b.flour, quantity: '1' }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(erp.manufacturing.explodeBom(ctx, b.loaf, '1')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    const lines = [{ componentItemId: b.flour, quantity: '1' }]
    await expect(
      erp.manufacturing.createBom(ctx, { itemId: b.loaf, lines, outputQuantity: '0.0000001' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.loaf,
        lines: [{ componentItemId: b.flour, quantity: '1', scrapPercent: '100.5' }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.loaf,
        lines: [{ componentItemId: b.flour, quantity: '1', scrapPercent: '-1' }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(erp.manufacturing.activateBom(ctx, 'nope')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.loaf,
        lines: [
          { componentItemId: b.flour, quantity: '1' },
          { componentItemId: 'missing', quantity: '1' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  },

  'checks permission and audits every command': async (erp, b) => {
    const reader = bakeryCtx('u_reader', ['manufacturing.read', 'catalog.read'])
    const lines = [{ componentItemId: b.flour, quantity: '1' }]
    await expect(
      erp.manufacturing.createBom(reader, { itemId: b.loaf, lines }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    const v1 = await erp.manufacturing.createBom(ctx, { itemId: b.loaf, lines })
    await expect(erp.manufacturing.activateBom(reader, v1.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    const nobody = bakeryCtx('u_nobody', [])
    await expect(erp.manufacturing.explodeBom(nobody, b.loaf, '1')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(erp.manufacturing.boms(nobody)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(erp.manufacturing.getBom(nobody, v1.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    // A reader can still read.
    expect((await erp.manufacturing.getBom(reader, v1.id)).lines).toHaveLength(1)

    expect((await erp.audit.timeline(ctx, 'mfg_bom', v1.id)).map((e) => e.action)).toEqual([
      'manufacturing.bom.created',
    ])
    await erp.manufacturing.activateBom(ctx, v1.id)
    expect((await erp.audit.timeline(ctx, 'mfg_bom', v1.id)).map((e) => e.action)).toEqual([
      'manufacturing.bom.created',
      'manufacturing.bom.activated',
    ])
    // Activating the active version writes nothing.
    await erp.manufacturing.activateBom(ctx, v1.id)
    expect(await erp.audit.timeline(ctx, 'mfg_bom', v1.id)).toHaveLength(2)
    // Refused commands leave no trace.
    await expect(
      erp.manufacturing.createBom(ctx, {
        itemId: b.flour,
        lines: [{ componentItemId: b.flour, quantity: '1' }],
      }),
    ).rejects.toMatchObject({ code: 'BOM_CYCLE' })
    expect(await erp.manufacturing.boms(ctx, { itemId: b.flour })).toEqual([])
  },

  'keeps tenants apart': async (erp, b) => {
    await erp.manufacturing.createBom(ctx, {
      itemId: b.loaf,
      lines: [{ componentItemId: b.flour, quantity: '1' }],
      activate: true,
    })
    const other = { ...bakeryCtx(), tenantId: 't_other' }
    expect(await erp.manufacturing.boms(other)).toEqual([])
    await expect(erp.manufacturing.explodeBom(other, b.loaf, '1')).rejects.toBeDefined()
  },
}

/**
 * Concurrent writers: two recipes that would only form a loop together, and
 * two activations of different versions, never leave a cycle or two active versions.
 */
async function contention(erp: MfgErp, b: Bakery, db: TestDatabase) {
  const lines = (componentItemId: string) => [{ componentItemId, quantity: '1' }]
  const create = (itemId: string, component: string) =>
    db.inTransaction((tx) =>
      erp
        .withTx(tx)
        .manufacturing.createBom(ctx, { itemId, lines: lines(component), activate: true }),
    )
  const loops = await Promise.allSettled([create(b.dough, b.loaf), create(b.loaf, b.dough)])
  expect(loops.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  for (const r of loops.filter((x) => x.status === 'rejected')) {
    expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'BOM_CYCLE' })
  }

  const v1 = await erp.manufacturing.createBom(ctx, { itemId: b.box, lines: lines(b.flour) })
  const v2 = await erp.manufacturing.createBom(ctx, { itemId: b.box, lines: lines(b.flour) })
  const activate = (id: string) =>
    db.inTransaction((tx) => erp.withTx(tx).manufacturing.activateBom(ctx, id))
  const both = await Promise.allSettled([activate(v1.id), activate(v2.id)])
  expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
  expect(await erp.manufacturing.boms(ctx, { itemId: b.box, activeOnly: true })).toHaveLength(1)

  // Two new versions at once get different numbers, or one is told to retry.
  const twins = await Promise.allSettled([
    db.inTransaction((tx) =>
      erp.withTx(tx).manufacturing.createBom(ctx, { itemId: b.water, lines: lines(b.flour) }),
    ),
    db.inTransaction((tx) =>
      erp.withTx(tx).manufacturing.createBom(ctx, { itemId: b.water, lines: lines(b.flour) }),
    ),
  ])
  expect(twins.every((r) => r.status === 'fulfilled')).toBe(true)
  expect((await erp.manufacturing.boms(ctx, { itemId: b.water })).map((x) => x.version)).toEqual([
    1, 2,
  ])
}

async function run(db: TestDatabase, scenario: Scenario) {
  const { erp } = await bootMfg(db)
  try {
    await scenario(erp, await setUpBakery(erp, ctx), db)
  } finally {
    await db.close()
  }
}

describe('bills of materials on sqlite', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      await run(openSqlite(), scenario)
    })
  }
})

describe.skipIf(engineUrls.postgres === undefined)('bills of materials on postgres', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      if (engineUrls.postgres !== undefined)
        await run(await openPostgres(engineUrls.postgres), scenario)
    }, 120_000)
  }
  it('serialises writers', async () => {
    if (engineUrls.postgres !== undefined)
      await run(await openPostgres(engineUrls.postgres), contention)
  }, 120_000)
})

describe.skipIf(engineUrls.mysql === undefined)('bills of materials on mysql', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      if (engineUrls.mysql !== undefined) await run(await openMysql(engineUrls.mysql), scenario)
    }, 120_000)
  }
  it('serialises writers', async () => {
    if (engineUrls.mysql !== undefined) await run(await openMysql(engineUrls.mysql), contention)
  }, 120_000)
})
