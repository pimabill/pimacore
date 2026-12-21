import { type Ctx, token } from '@pimacore/core'

/**
 * Lets a module that records quantities in an item's alternate units say
 * whether a unit is still used, so the catalog never removes one that is.
 * Optional: with no provider installed, no unit counts as used.
 */
export interface ItemUnitUsage {
  isUsed(ctx: Ctx, itemId: string, unit: string): Promise<boolean>
}

export const itemUnitUsageApi = token<ItemUnitUsage>('catalog.unit_usage')
