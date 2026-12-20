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
