import { ErpError } from '@pimacore/core'
import type { CatalogStore } from './store'
import { convertToBase, UNIT_UNKNOWN } from './units'

/**
 * `quantity` of `unit` in the item's base unit. The base unit or a defined
 * unit converts. `lock` takes a shared lock on the unit row, for moves that store
 * the result: a concurrent removal then waits for them.
 */
export async function convertQuantity(
  store: CatalogStore,
  itemId: string,
  quantity: string,
  unit: string,
  lock: boolean,
): Promise<string> {
  const item = await store.item(itemId)
  const name = unit.trim()
  if (name === item.unit) {
    return convertToBase(quantity, '1', { itemId, unit: name, baseUnit: item.unit })
  }
  const row = await store.itemUnit(itemId, name, lock)
  if (row === undefined) {
    throw new ErpError({
      code: UNIT_UNKNOWN,
      message: `Item ${item.code} has no unit ${name}; it is counted in ${item.unit}.`,
      fix: `Define the unit with catalog.item.unit.define first, or use ${item.unit}.`,
      details: { itemId, unit: name, baseUnit: item.unit },
    })
  }
  return convertToBase(quantity, row.factor, { itemId, unit: name, baseUnit: item.unit })
}
