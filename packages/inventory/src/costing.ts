import { type Ctx, ErpError, invalidInput, type ModuleRuntime, optionalDep } from '@pimacore/core'
import { settingsApi } from '@pimacore/settings'
import type { Costing } from './types'

/** The setting that chooses how the tenant values stock. */
export const COSTING_SETTING = 'inventory.costing'

/** The costing method was changed after the tenant had stock moves, which would leave their values on the old method. */
export const COSTING_LOCKED = 'COSTING_LOCKED'

export const COSTINGS: readonly Costing[] = ['moving_average', 'fifo']

/** A costing setting value, or `INVALID_INPUT` when it names no method. */
export function parseCosting(value: unknown): Costing {
  if (value === 'moving_average' || value === 'fifo') return value
  throw invalidInput(
    `${COSTING_SETTING} must be one of ${COSTINGS.join(', ')}.`,
    { setting: COSTING_SETTING },
    `Set ${COSTING_SETTING} to moving_average or fifo.`,
  )
}

/** How the tenant values stock: moving average unless the setting says otherwise. */
export async function costingOf(
  runtime: ModuleRuntime,
  ctx: Ctx,
  current = false,
): Promise<Costing> {
  const settings = optionalDep(runtime, settingsApi)
  if (settings === undefined) return 'moving_average'
  const value = await settings.get(ctx, COSTING_SETTING, current)
  return value === null ? 'moving_average' : parseCosting(value)
}

export function costingLocked(current: Costing, requested: Costing): ErpError {
  return new ErpError({
    code: COSTING_LOCKED,
    message: `Stock is already valued by ${current}, and the tenant has stock moves, so it cannot change to ${requested}.`,
    fix: 'Choose the costing method before the first stock move. Moves already recorded keep the values they were made with.',
    details: { current, requested },
  })
}
