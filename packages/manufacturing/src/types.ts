import type { Money } from '@pimacore/core'

export interface BomLineInput {
  readonly componentItemId: string
  /** An exact decimal in `unit`, or in the component's base unit when there is no unit. */
  readonly quantity: string
  /** One of the component's defined units. Omit it to give the quantity in the base unit. */
  readonly unit?: string
  /** Extra percent to allow for waste, such as `"2.5"`. Defaults to `"0"`. */
  readonly scrapPercent?: string
}

export interface CreateBomInput {
  readonly itemId: string
  /** How much of the item one run of this recipe makes, in the item's base unit. Defaults to `"1"`. */
  readonly outputQuantity?: string
  readonly lines: readonly BomLineInput[]
  /** Make this the item's active version, replacing the current one. Defaults to false. */
  readonly activate?: boolean
}

export interface BomLine {
  readonly position: number
  readonly componentItemId: string
  /** As entered. */
  readonly quantity: string
  /** The unit the quantity was entered in; null for the base unit. */
  readonly unit: string | null
  /** The quantity in the component's base unit. */
  readonly baseQuantity: string
  readonly scrapPercent: string
}

export interface Bom {
  readonly id: string
  readonly itemId: string
  readonly version: number
  readonly outputQuantity: string
  readonly active: boolean
  readonly createdAt: string
  readonly lines: readonly BomLine[]
}

export interface ListBomsFilter {
  readonly itemId?: string
  readonly activeOnly?: boolean
}

export interface RawNeed {
  readonly itemId: string
  /** In the component's base unit, rounded up to the next millionth. */
  readonly quantity: string
}

export interface Explosion {
  readonly itemId: string
  /** The quantity of the item that was asked for, in its base unit. */
  readonly quantity: string
  /** The active version of the item that was expanded. */
  readonly bomId: string
  /** Raw components only (those without an active version of their own), by item id. */
  readonly components: readonly RawNeed[]
}

export type ProductionStatus = 'planned' | 'completed' | 'reversed'

export interface PlanProductionInput {
  readonly itemId: string
  /** The recipe version to use. Defaults to the item's active version, which is then fixed for this order. */
  readonly bomId?: string
  /** Where components come from and finished goods go. */
  readonly locationId: string
  /** How much is planned, in the item's base unit. */
  readonly quantity: string
  /** The order number. Defaults to the next `PO-` number. It is also the finished goods' lot code unless one is given on completion. */
  readonly number?: string
  /** Planning twice with the same key and request returns the first order. */
  readonly idempotencyKey: string
}

export interface CompleteProductionInput {
  readonly orderId: string
  /** The good output, in the item's base unit. */
  readonly producedQuantity: string
  /** Output made but lost. Components are used up for it, and its cost stays in the good output unless a waste account is set. Defaults to `"0"`. */
  readonly wasteQuantity?: string
  /** Components used beyond the recipe, in each component's base unit. Their cost is waste when a waste account is set. */
  readonly extraComponents?: readonly { readonly itemId: string; readonly quantity: string }[]
  /** Labour and other costs added to the goods, in the items' currency. Needs an overhead account. */
  readonly overhead?: Money
  /** The lot of the finished goods, for an item with lots. Defaults to the order number. */
  readonly lot?: string
  /** The finished goods' expiry. For a `lot_expiry` item it defaults to the earliest expiry among the components' lots. */
  readonly expiresOn?: string
  /** Defaults to today. */
  readonly occurredOn?: string
  /** Defaults to the `manufacturing.wip_account_id` setting. */
  readonly wipAccountId?: string
  /** Credited with the overhead. Defaults to the `manufacturing.overhead_account_id` setting. */
  readonly overheadAccountId?: string
  /** Debited with the cost of waste. Defaults to the `manufacturing.waste_account_id` setting; with neither, waste stays in the cost of the good output. */
  readonly wasteAccountId?: string
  /** Completing twice with the same key returns the completed order. */
  readonly idempotencyKey: string
}

export interface ReverseProductionInput {
  readonly orderId: string
  readonly reason: string
  /** Defaults to today. */
  readonly occurredOn?: string
  /** Reversing twice with the same key returns the reversed order. */
  readonly idempotencyKey: string
}

export interface ListProductionOrdersFilter {
  readonly itemId?: string
  readonly status?: ProductionStatus
}

export interface ProductionOrder {
  readonly id: string
  readonly number: string
  readonly bomId: string
  readonly itemId: string
  readonly locationId: string
  readonly plannedQuantity: string
  readonly status: ProductionStatus
  /** Good output; `"0"` until completed. */
  readonly producedQuantity: string
  readonly wasteQuantity: string
  /** Overhead in minor units of `currency`. */
  readonly overheadMinor: string
  readonly currency: string | null
  /** The finished goods' lot, if the item has lots. */
  readonly lotCode: string | null
  readonly completedOn: string | null
  /** The stock move that took the components out. */
  readonly issueMoveId: string | null
  /** The stock move that brought the finished goods in. */
  readonly receiptMoveId: string | null
  readonly createdAt: string
  readonly updatedAt: string
}
