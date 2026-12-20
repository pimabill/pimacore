import { type CatalogInternal, catalogApi } from '@pimacore/catalog'
import {
  type CommandContext,
  defineCommand,
  defineQuery,
  ErpError,
  invalidInput,
  knownErrorCodes,
  newId,
  type PublicOperations,
  s,
  useDeps,
} from '@pimacore/core'
import { toBigIntValue, toBoolValue } from '@pimacore/storage'
import { BomGraph, cycleError, notFoundBom } from './graph'
import { fromMicro, toMicro } from './quantity'
import { type BomLineRow, type BomRow, ManufacturingStore, rowToBom } from './store'
import type { Bom, Explosion } from './types'

export const manufacturingDeps = { catalog: catalogApi } as const

const MAX_SCRAP_MICRO = 100n * 10n ** 6n

const lineInput = s.object({
  componentItemId: s.id(),
  quantity: s.decimal({ positive: true }),
  unit: s.string({ min: 1, max: 32 }).optional(),
  scrapPercent: s.decimal({ nonNegative: true }).optional(),
})

/** An item that can be made or used up: goods, never a service. */
async function goods(catalog: CatalogInternal, cx: CommandContext, itemId: string, what: string) {
  const item = await catalog.get(cx.ctx, itemId)
  if (item.kind === 'service') {
    throw invalidInput(
      `${item.code} is a service, and a bill of materials ${what} goods only.`,
      { itemId: item.id, kind: item.kind },
      'Use a goods item, or change its kind with catalog.item.update first.',
    )
  }
  return item
}

async function refuseCycle(
  cx: CommandContext,
  graph: BomGraph,
  itemId: string,
  components: readonly string[],
): Promise<void> {
  const path = await graph.findCycle(itemId, components)
  if (path === undefined) return
  const { catalog } = useDeps(cx.runtime, manufacturingDeps)
  const codes: string[] = []
  for (const id of path) codes.push((await catalog.get(cx.ctx, id)).code)
  throw cycleError(codes, path)
}

function lostRace(itemId: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.RETRYABLE_CONFLICT,
    message: `Another request changed the bills of materials of item ${itemId} at the same time.`,
    fix: 'Retry the whole transaction.',
    retryable: true,
    details: { itemId },
  })
}

export const createBom = defineCommand({
  name: 'manufacturing.bom.create',
  permission: 'manufacturing.write',
  description:
    'Add a new version of the recipe for an item: what one run makes and the components it uses, each in any unit the component has, with an allowance for scrap. A version is never edited afterwards. With activate it becomes the item’s active version. Refused with BOM_CYCLE when an item would contain itself at any depth.',
  input: s.object({
    itemId: s.id(),
    outputQuantity: s.decimal({ positive: true }).optional(),
    lines: s.array(lineInput, { min: 1, max: 500 }),
    activate: s.boolean().optional(),
  }),
  async handler(cx, input): Promise<Bom> {
    const { catalog } = useDeps(cx.runtime, manufacturingDeps)
    const item = await goods(catalog, cx, input.itemId, 'makes')
    const outputMicro = toMicro(input.outputQuantity ?? '1', 'outputQuantity')
    if (outputMicro <= 0n) {
      throw invalidInput(
        'outputQuantity must be more than zero.',
        { path: 'outputQuantity' },
        'Give how much one run of the recipe makes.',
      )
    }
    const rows: Omit<BomLineRow, 'tenant_id' | 'bom_id' | 'id'>[] = []
    for (const [index, line] of input.lines.entries()) {
      const path = `lines[${index}]`
      await goods(catalog, cx, line.componentItemId, 'uses')
      const unit = line.unit?.trim()
      const base =
        unit === undefined
          ? fromMicro(toMicro(line.quantity, `${path}.quantity`))
          : await catalog.toBase(cx.ctx, line.componentItemId, line.quantity, unit)
      const baseMicro = toMicro(base, `${path}.quantity`)
      if (baseMicro <= 0n) {
        throw invalidInput(
          `${path}.quantity is less than one millionth of the base unit.`,
          { path: `${path}.quantity` },
          'Give a larger quantity.',
        )
      }
      const scrapMicro = toMicro(line.scrapPercent ?? '0', `${path}.scrapPercent`)
      if (scrapMicro > MAX_SCRAP_MICRO) {
        throw invalidInput(
          `${path}.scrapPercent is more than 100.`,
          { path: `${path}.scrapPercent` },
          'Give the scrap as a percent between 0 and 100.',
        )
      }
      rows.push({
        position: BigInt(index),
        component_item_id: line.componentItemId,
        quantity: fromMicro(toMicro(line.quantity, `${path}.quantity`)),
        unit: unit ?? null,
        base_quantity: fromMicro(baseMicro),
        scrap_percent: fromMicro(scrapMicro),
      })
    }

    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    await store.lockGraph()
    await refuseCycle(cx, new BomGraph(store, true), item.id, [
      ...new Set(rows.map((row) => row.component_item_id)),
    ])

    const versions = await store.lockedVersions(item.id)
    const version = versions.reduce(
      (max, row) => Math.max(max, Number(toBigIntValue(row.version))),
      0,
    )
    const previous =
      input.activate === true ? versions.find((row) => toBoolValue(row.active)) : undefined
    const now = cx.runtime.clock.now().toISOString()
    const bom: BomRow = {
      tenant_id: store.tenantId,
      id: newId(cx.runtime.clock.now().getTime()),
      item_id: item.id,
      version: BigInt(version + 1),
      output_quantity: fromMicro(outputMicro),
      active: input.activate === true,
      created_at: now,
    }
    if (previous !== undefined) await store.setActive(previous.id, false)
    if (!(await store.insertBom(bom))) throw lostRace(item.id)
    const lines = rows.map(
      (row): BomLineRow => ({
        ...row,
        tenant_id: store.tenantId,
        id: newId(cx.runtime.clock.now().getTime()),
        bom_id: bom.id,
      }),
    )
    await store.insertLines(lines)

    cx.audit({
      action: 'manufacturing.bom.created',
      entityType: 'mfg_bom',
      entityId: bom.id,
      changes: {
        itemId: { from: null, to: item.id },
        version: { from: null, to: version + 1 },
        active: { from: null, to: bom.active },
        ...(previous === undefined ? {} : { replacedBomId: { from: null, to: previous.id } }),
      },
    })
    cx.emit({
      type: 'manufacturing.bom.created',
      payload: { bomId: bom.id, itemId: item.id, version: version + 1, active: bom.active },
      aggregateType: 'mfg_bom',
      aggregateId: bom.id,
    })
    return rowToBom(bom, lines)
  },
})

export const activateBom = defineCommand({
  name: 'manufacturing.bom.activate',
  permission: 'manufacturing.write',
  description:
    'Make a version the active recipe of its item; the version that was active stops being active. Activating the active version changes nothing. Refused with BOM_CYCLE when it would make an item contain itself at any depth.',
  input: s.object({ bomId: s.id() }),
  async handler(cx, input): Promise<Bom> {
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    await store.lockGraph()
    const bom = await store.bom(input.bomId, true)
    const lines = await store.lines(bom.id, true)
    if (toBoolValue(bom.active)) {
      cx.unchanged('version already active')
      return rowToBom(bom, lines)
    }
    await refuseCycle(cx, new BomGraph(store, true), bom.item_id, [
      ...new Set(lines.map((line) => line.component_item_id)),
    ])
    const versions = await store.lockedVersions(bom.item_id)
    const previous = versions.find((row) => toBoolValue(row.active))
    if (previous !== undefined) await store.setActive(previous.id, false)
    await store.setActive(bom.id, true)
    cx.audit({
      action: 'manufacturing.bom.activated',
      entityType: 'mfg_bom',
      entityId: bom.id,
      changes: {
        active: { from: false, to: true },
        ...(previous === undefined ? {} : { replacedBomId: { from: null, to: previous.id } }),
      },
    })
    cx.emit({
      type: 'manufacturing.bom.activated',
      payload: { bomId: bom.id, itemId: bom.item_id, replacedBomId: previous?.id ?? null },
      aggregateType: 'mfg_bom',
      aggregateId: bom.id,
    })
    return rowToBom({ ...bom, active: true }, lines)
  },
})

export const getBom = defineQuery({
  name: 'manufacturing.bom.get',
  permission: 'manufacturing.read',
  description: 'One version of a recipe, with its lines.',
  input: s.object({ bomId: s.id() }),
  async handler(cx, input): Promise<Bom> {
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    const bom = await store.bom(input.bomId)
    return rowToBom(bom, await store.lines(bom.id))
  },
})

export const listBoms = defineQuery({
  name: 'manufacturing.bom.list',
  permission: 'manufacturing.read',
  description:
    'Versions of recipes, by item and version, optionally for one item or active ones only.',
  input: s.object({ itemId: s.id().optional(), activeOnly: s.boolean().optional() }),
  async handler(cx, input): Promise<Bom[]> {
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    const rows = await store.boms({
      ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
      ...(input.activeOnly === undefined ? {} : { activeOnly: input.activeOnly }),
    })
    const boms: Bom[] = []
    for (const row of rows) boms.push(rowToBom(row, await store.lines(row.id)))
    return boms
  },
})

export const explodeBom = defineQuery({
  name: 'manufacturing.bom.explode',
  permission: 'manufacturing.read',
  description:
    'The raw components needed to make a quantity of an item, in base units: sub-assemblies (components with an active version of their own) are expanded at any depth, scrap is applied, and each raw component is rounded up to the next millionth once, at the end. Changes nothing.',
  input: s.object({ itemId: s.id(), quantity: s.decimal({ positive: true }) }),
  async handler(cx, input): Promise<Explosion> {
    const quantityMicro = toMicro(input.quantity, 'quantity')
    if (quantityMicro <= 0n) {
      throw invalidInput('quantity must be more than zero.', { path: 'quantity' })
    }
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    const result = await new BomGraph(store, false).explode(input.itemId, quantityMicro)
    if (result === undefined) throw notFoundBom(input.itemId)
    return {
      itemId: input.itemId,
      quantity: fromMicro(quantityMicro),
      bomId: result.bomId,
      components: result.components,
    }
  },
})

export const manufacturingCommands = [createBom, activateBom] as const
export const manufacturingQueries = [getBom, listBoms, explodeBom] as const

/** The manufacturing module's public operations by name, with their input and result types, for typed clients. */
export type ManufacturingOperations = PublicOperations<
  (typeof manufacturingCommands)[number] | (typeof manufacturingQueries)[number]
>
