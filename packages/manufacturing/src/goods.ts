import type { CatalogInternal } from '@pimacore/catalog'
import { type CommandContext, invalidInput } from '@pimacore/core'

/** An item that can be made or used up: goods, never a service. */
export async function goods(
  catalog: CatalogInternal,
  cx: CommandContext,
  itemId: string,
  what: string,
) {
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
