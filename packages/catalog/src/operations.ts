import {
  defineCommand,
  defineQuery,
  ErpError,
  knownErrorCodes,
  newId,
  type PublicOperations,
  s,
} from '@pimacore/core'
import { isUniqueViolation, toBoolValue, toNullableString } from '@pimacore/storage'
import { CatalogStore, type ItemRow, rowToItem } from './store'
import type { Item } from './types'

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

export const catalogCommands = [createItem, updateItem] as const
export const catalogQueries = [getItem, listItems] as const

/** The catalog module's public operations by name, with their input and result types, for typed clients. */
export type CatalogOperations = PublicOperations<
  (typeof catalogCommands)[number] | (typeof catalogQueries)[number]
>
