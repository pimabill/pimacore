import type { Money } from '@pimacore/core'

/** A sellable thing. Catalog only: no stock, no valuation, no inventory pack. */
/** Goods are things you can hold and count, so they can have stock; a service cannot. */
export type ItemKind = 'goods' | 'service'

export interface Item {
  readonly id: string
  readonly tenantId: string
  readonly code: string
  readonly name: string
  readonly unit: string
  readonly unitPrice: Money
  readonly taxCode: string | null
  readonly active: boolean
  readonly kind: ItemKind
}

export interface CreateItemInput {
  readonly code: string
  readonly name: string
  readonly unit: string
  readonly unitPrice: Money
  readonly taxCode?: string | null
  /** Defaults to true. */
  readonly active?: boolean
  /** Defaults to goods. */
  readonly kind?: ItemKind
}

export interface UpdateItemInput {
  readonly name?: string
  readonly unit?: string
  readonly unitPrice?: Money
  readonly taxCode?: string | null
  readonly active?: boolean
  readonly kind?: ItemKind
}

/** Another unit an item is counted in; the item's own `unit` is its base unit, with factor 1. */
export interface ItemUnit {
  readonly itemId: string
  readonly unit: string
  /** Exact decimal string: how many base units one of this unit holds. */
  readonly factor: string
}

export interface DefineItemUnitInput {
  readonly unit: string
  /** How many base units one of this unit holds, as an exact decimal string such as "50" or "0.001". */
  readonly factor: string
}
