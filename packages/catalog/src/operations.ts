import {
  type CommandContext,
  type Ctx,
  defineCommand,
  defineQuery,
  ErpError,
  knownErrorCodes,
  type ModuleRuntime,
  newId,
  optionalDep,
  type PublicOperations,
  s,
} from '@pimacore/core'
import { isUniqueViolation, toBoolValue, toNullableString } from '@pimacore/storage'
import { convertQuantity } from './convert'
import { CatalogStore, type ItemRow, type ItemUnitRow, rowToItem, rowToItemUnit } from './store'
import type { Item, ItemUnit } from './types'
import { normalizeFactor, UNIT_IN_USE } from './units'
import { itemUnitUsageApi } from './usage'

const taxCode = s.string({ min: 1, max: 32 }).nullable().optional()
const kind = s.enum(['goods', 'service'] as const)

export const createItem = defineCommand({
  name: 'catalog.item.create',
  permission: 'catalog.write',
  description:
    'Create a product or service with a code, unit, price and optional tax code. Kind is goods (the default) or service; only goods can have stock.',
  input: s.object({
    code: s.string({ min: 1, max: 64 }),
    name: s.string({ min: 1, max: 255 }),
    unit: s.string({ min: 1, max: 32 }),
    unitPrice: s.money(),
    taxCode,
    active: s.boolean().optional(),
    kind: kind.optional(),
  }),
  async handler(cx, input): Promise<Item> {
    if (input.unitPrice.isNegative()) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: 'An item unit price cannot be negative.',
        fix: 'Use a price of zero or more; discounts belong on document lines.',
        details: { path: 'unitPrice' },
      })
    }
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    const now = cx.runtime.clock.now()
    const row: ItemRow = {
      tenant_id: store.tenantId,
      id: newId(now.getTime()),
      code: input.code,
      name: input.name,
      unit: input.unit,
      unit_price_minor: input.unitPrice.amount,
      unit_price_currency: input.unitPrice.currency,
      tax_code: input.taxCode ?? null,
      active: input.active ?? true,
      created_at: now.toISOString(),
      kind: input.kind ?? 'goods',
    }
    try {
      await store.table().insert(row)
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Item code ${row.code} already exists for this tenant.`,
          fix: 'Pick a different code, or use the existing item.',
          details: { code: row.code },
        })
      }
      throw error
    }
    cx.audit({
      action: 'item.created',
      entityType: 'item',
      entityId: row.id,
      changes: {
        code: { from: null, to: row.code },
        name: { from: null, to: row.name },
        unit: { from: null, to: row.unit },
        unit_price_minor: { from: null, to: row.unit_price_minor.toString() },
        unit_price_currency: { from: null, to: row.unit_price_currency },
        tax_code: { from: null, to: row.tax_code },
        active: { from: null, to: row.active },
        kind: { from: null, to: row.kind },
      },
    })
    cx.emit({
      type: 'item.created',
      payload: { itemId: row.id, code: row.code, name: row.name },
      aggregateType: 'item',
      aggregateId: row.id,
    })
    return rowToItem(row)
  },
})

export const updateItem = defineCommand({
  name: 'catalog.item.update',
  permission: 'catalog.write',
  description:
    "Change an item's name, unit, price, tax code, kind or active flag. Omitted fields are kept; the code never changes.",
  input: s.object({
    itemId: s.id(),
    name: s.string({ min: 1, max: 255 }).optional(),
    unit: s.string({ min: 1, max: 32 }).optional(),
    unitPrice: s.money().optional(),
    taxCode,
    active: s.boolean().optional(),
    kind: kind.optional(),
  }),
  async handler(cx, input): Promise<Item> {
    if (input.unitPrice?.isNegative() === true) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: 'An item unit price cannot be negative.',
        fix: 'Use a price of zero or more; discounts belong on document lines.',
        details: { path: 'unitPrice' },
      })
    }
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    const before = await store.item(input.itemId)
    if (input.unit !== undefined && input.unit !== before.unit) {
      const defined = await store.itemUnits(before.id)
      if (defined.length > 0) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Item ${before.code} has other units defined against its base unit ${before.unit}; changing the base unit would make their factors wrong.`,
          fix: 'Remove the item’s other units with catalog.item.unit.remove, change the base unit, then define them again.',
          details: { itemId: before.id, units: defined.map((row) => row.unit) },
        })
      }
    }
    const after: ItemRow = {
      ...before,
      name: input.name ?? before.name,
      unit: input.unit ?? before.unit,
      unit_price_minor: input.unitPrice?.amount ?? before.unit_price_minor,
      unit_price_currency: input.unitPrice?.currency ?? before.unit_price_currency,
      tax_code: input.taxCode === undefined ? toNullableString(before.tax_code) : input.taxCode,
      active: input.active ?? toBoolValue(before.active),
      kind: input.kind ?? before.kind,
    }
    const changes: Record<string, { from: unknown; to: unknown }> = {}
    const compare = (key: string, from: unknown, to: unknown) => {
      if (from !== to) changes[key] = { from, to }
    }
    compare('name', before.name, after.name)
    compare('unit', before.unit, after.unit)
    compare('unit_price_minor', String(before.unit_price_minor), String(after.unit_price_minor))
    compare('unit_price_currency', before.unit_price_currency, after.unit_price_currency)
    compare('tax_code', toNullableString(before.tax_code), after.tax_code)
    compare('active', toBoolValue(before.active), after.active)
    compare('kind', before.kind, after.kind)
    if (Object.keys(changes).length === 0) {
      cx.unchanged('no field differs')
      return rowToItem(before)
    }
    await store
      .table()
      .update()
      .set({
        name: after.name,
        unit: after.unit,
        unit_price_minor: after.unit_price_minor,
        unit_price_currency: after.unit_price_currency,
        tax_code: after.tax_code,
        active: after.active,
        kind: after.kind,
      })
      .where('id', '=', before.id)
      .execute()
    cx.audit({ action: 'item.updated', entityType: 'item', entityId: before.id, changes })
    cx.emit({
      type: 'item.updated',
      payload: { itemId: before.id, fields: Object.keys(changes) },
      aggregateType: 'item',
      aggregateId: before.id,
    })
    return rowToItem(after)
  },
})

export const getItem = defineQuery({
  name: 'catalog.item.get',
  permission: 'catalog.read',
  description: 'Read one item.',
  input: s.object({ itemId: s.id() }),
  async handler(cx, input): Promise<Item> {
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    return rowToItem(await store.item(input.itemId))
  },
})

export const listItems = defineQuery({
  name: 'catalog.item.list',
  permission: 'catalog.read',
  description:
    'List items by code, optionally only goods or only services. Inactive items are included unless activeOnly is set.',
  input: s.object({
    activeOnly: s.boolean().optional(),
    kind: kind.optional(),
    limit: s.integer({ min: 1, max: 1000 }).optional(),
    offset: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<Item[]> {
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    const rows = await store.list({
      activeOnly: input.activeOnly ?? false,
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      limit: input.limit ?? 100,
      offset: input.offset ?? 0,
    })
    return rows.map(rowToItem)
  },
})

const unitName = s.string({ min: 1, max: 32 })

export const defineItemUnit = defineCommand({
  name: 'catalog.item.unit.define',
  permission: 'catalog.write',
  description:
    'Define another unit an item is counted in, with how many of its base unit (the item’s own unit) one holds, for example a 50 kg bag of an item counted in kg. Defining the same unit and factor again changes nothing; a unit that stock moves already use cannot change factor.',
  input: s.object({ itemId: s.id(), unit: unitName, factor: s.decimal({ positive: true }) }),
  async handler(cx, input): Promise<ItemUnit> {
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    const item = await store.item(input.itemId)
    const unit = input.unit.trim()
    if (unit.length === 0) {
      throw invalidUnit('A unit needs a name.')
    }
    if (unit === item.unit) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: `${unit} is already the base unit of ${item.code}, with a factor of 1.`,
        fix: 'Define only other units; the base unit always works.',
        details: { path: 'unit', itemId: item.id },
      })
    }
    const factor = normalizeFactor(input.factor)
    const existing = await store.lockItemUnit(item.id, unit)
    if (existing !== undefined) {
      return changeFactor(cx, store, existing, factor)
    }
    const row = {
      tenant_id: store.tenantId,
      item_id: item.id,
      unit,
      factor,
      created_at: cx.runtime.clock.now().toISOString(),
    }
    if (!(await store.insertItemUnit(row))) {
      // Lost a race with a twin: whatever it wrote is now there to compare with.
      const winner = await store.lockItemUnit(item.id, unit)
      if (winner === undefined) throw lostRace(item.id, unit)
      return changeFactor(cx, store, winner, factor)
    }
    cx.audit({
      action: 'item.unit.defined',
      entityType: 'item',
      entityId: item.id,
      changes: { unit: { from: null, to: unit }, factor: { from: null, to: factor } },
    })
    cx.emit({
      type: 'item.unit.defined',
      payload: { itemId: item.id, unit, factor },
      aggregateType: 'item',
      aggregateId: item.id,
    })
    return rowToItemUnit(row)
  },
})

function invalidUnit(message: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.INVALID_INPUT,
    message,
    fix: 'Give the unit a short name such as bag, box or kg.',
    details: { path: 'unit' },
  })
}

function lostRace(itemId: string, unit: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.RETRYABLE_CONFLICT,
    message: `Another request changed unit ${unit} of item ${itemId} at the same time.`,
    fix: 'Retry the whole transaction.',
    retryable: true,
    details: { itemId, unit },
  })
}

async function unitIsUsed(
  cx: { runtime: ModuleRuntime; ctx: Ctx },
  itemId: string,
  unit: string,
): Promise<boolean> {
  const usage = optionalDep(cx.runtime, itemUnitUsageApi)
  return usage === undefined ? false : usage.isUsed(cx.ctx, itemId, unit)
}

async function changeFactor(
  cx: CommandContext,
  store: CatalogStore,
  existing: ItemUnitRow,
  factor: string,
): Promise<ItemUnit> {
  if (existing.factor === factor) {
    cx.unchanged('unit already defined with this factor')
    return rowToItemUnit(existing)
  }
  if (await unitIsUsed(cx, existing.item_id, existing.unit)) {
    throw new ErpError({
      code: UNIT_IN_USE,
      message: `Unit ${existing.unit} of item ${existing.item_id} is used by stock moves, so its factor stays ${existing.factor}.`,
      fix: 'Define a new unit with the new factor, such as bag50, and use it for new moves.',
      details: { itemId: existing.item_id, unit: existing.unit },
    })
  }
  await store
    .unitTable()
    .update()
    .set({ factor })
    .where('item_id', '=', existing.item_id)
    .where('unit', '=', existing.unit)
    .execute()
  cx.audit({
    action: 'item.unit.changed',
    entityType: 'item',
    entityId: existing.item_id,
    changes: {
      unit: { from: existing.unit, to: existing.unit },
      factor: { from: existing.factor, to: factor },
    },
  })
  cx.emit({
    type: 'item.unit.defined',
    payload: { itemId: existing.item_id, unit: existing.unit, factor },
    aggregateType: 'item',
    aggregateId: existing.item_id,
  })
  return { itemId: existing.item_id, unit: existing.unit, factor }
}

export const removeItemUnit = defineCommand({
  name: 'catalog.item.unit.remove',
  permission: 'catalog.write',
  description:
    'Remove a unit from an item. Removing a unit that is not defined changes nothing; a unit that any stock move used cannot be removed.',
  input: s.object({ itemId: s.id(), unit: unitName }),
  async handler(cx, input): Promise<{ removed: boolean }> {
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    const item = await store.item(input.itemId)
    const unit = input.unit.trim()
    // The exclusive lock makes moves in flight finish, or wait, before the usage check.
    const existing = await store.lockItemUnit(item.id, unit)
    if (existing === undefined) {
      cx.unchanged('unit not defined')
      return { removed: false }
    }
    if (await unitIsUsed(cx, item.id, unit)) {
      throw new ErpError({
        code: UNIT_IN_USE,
        message: `Unit ${unit} of item ${item.code} is used by stock moves and cannot be removed.`,
        fix: 'Keep the unit; it is needed to read those moves. Stop using it for new moves instead.',
        details: { itemId: item.id, unit },
      })
    }
    await store
      .unitTable()
      .deleteFrom()
      .where('item_id', '=', item.id)
      .where('unit', '=', unit)
      .execute()
    cx.audit({
      action: 'item.unit.removed',
      entityType: 'item',
      entityId: item.id,
      changes: { unit: { from: unit, to: null }, factor: { from: existing.factor, to: null } },
    })
    cx.emit({
      type: 'item.unit.removed',
      payload: { itemId: item.id, unit },
      aggregateType: 'item',
      aggregateId: item.id,
    })
    return { removed: true }
  },
})

export const listItemUnits = defineQuery({
  name: 'catalog.item.unit.list',
  permission: 'catalog.read',
  description:
    'The other units an item is counted in, with their factors. The base unit is the item’s own unit.',
  input: s.object({ itemId: s.id() }),
  async handler(cx, input): Promise<ItemUnit[]> {
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    await store.item(input.itemId)
    return (await store.itemUnits(input.itemId)).map(rowToItemUnit)
  },
})

export const toBase = defineQuery({
  name: 'catalog.item.unit.to_base',
  permission: 'catalog.read',
  description:
    'Convert a quantity in one of an item’s units to its base unit, as an exact decimal string. The base unit always works with factor 1. Fails with QUANTITY_PRECISION when the result is not a whole number of millionths, and UNIT_UNKNOWN for a unit the item does not have.',
  input: s.object({ itemId: s.id(), quantity: s.decimal({ nonNegative: true }), unit: unitName }),
  async handler(cx, input): Promise<string> {
    const store = await CatalogStore.open(cx.runtime, cx.ctx)
    return convertQuantity(store, input.itemId, input.quantity, input.unit, false)
  },
})

export const catalogCommands = [createItem, updateItem, defineItemUnit, removeItemUnit] as const
export const catalogQueries = [getItem, listItems, listItemUnits, toBase] as const

/** The catalog module's public operations by name, with their input and result types, for typed clients. */
export type CatalogOperations = PublicOperations<
  (typeof catalogCommands)[number] | (typeof catalogQueries)[number]
>
