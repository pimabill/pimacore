import type { Money } from '@pimacore/core'

/** A sellable thing. Catalog only: no stock, no valuation, no inventory pack. */
export interface Item {
  readonly id: string
  readonly tenantId: string
  readonly code: string
  readonly name: string
  readonly unit: string
  readonly unitPrice: Money
  readonly taxCode: string | null
  readonly active: boolean
}

export interface CreateItemInput {
  readonly code: string
  readonly name: string
  readonly unit: string
  readonly unitPrice: Money
  readonly taxCode?: string | null
  /** Defaults to true. */
  readonly active?: boolean
}

export interface UpdateItemInput {
  readonly name?: string
  readonly unit?: string
  readonly unitPrice?: Money
  readonly taxCode?: string | null
  readonly active?: boolean
}
