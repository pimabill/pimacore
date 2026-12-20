import type { Money } from '@pimacore/core'

export type MoveKind = 'receipt' | 'issue' | 'transfer' | 'count' | 'reversal'

/**
 * How an item's stock is identified: `none` keeps one pool, `lot` keeps
 * batches by code, `lot_expiry` keeps batches by code with an expiry date.
 */
export type Tracking = 'none' | 'lot' | 'lot_expiry'

/**
 * How a tenant values stock, chosen with the `inventory.costing` setting
 * before its first move: `moving_average` (the default) costs every issue at
 * the item's average, `fifo` costs it from the oldest receipts first.
 */
export type Costing = 'moving_average' | 'fifo'

/** Which lot an issue or transfer takes first: earliest expiry (`fefo`) or oldest receipt (`fifo`). */
export type PickStrategy = 'fefo' | 'fifo'

export interface Location {
  readonly id: string
  readonly code: string
  readonly name: string
  readonly active: boolean
  readonly createdAt: string
}

export interface CreateLocationInput {
  readonly code: string
  readonly name: string
}

/** A tracked item's totals across all locations. */
export interface StockItem {
  readonly itemId: string
  readonly tracking: Tracking
  /** Exact decimal string. */
  readonly quantity: string
  /** Value at the tenant's costing method: the moving average, or the sum of the FIFO layers. */
  readonly value: Money
  /** `value / quantity`, rounded half-up to minor units; zero when out of stock. Under FIFO, the average of the layers still on hand. */
  readonly averageCost: Money
}

/** A tracked item's quantity at one location. */
export interface StockLevel {
  readonly itemId: string
  readonly locationId: string
  readonly quantity: string
}

export interface MoveLine {
  readonly itemId: string
  readonly locationId: string
  /**
   * The lot the line took stock from or put it into; null for items without
   * lots. Under FIFO, an item without lots shows the id of the hidden cost
   * layer the line used.
   */
  readonly lotId: string | null
  /** Signed: positive into the location, negative out of it. */
  readonly quantity: string
  /** Signed value the line added to or took from stock. */
  readonly value: Money
  /** The unit the line was entered in; null when it was entered in the item's base unit by default. */
  readonly enteredUnit: string | null
  /**
   * What was typed, in `enteredUnit`: signed like `quantity` for receipts,
   * issues and transfers, and the counted quantity for a count. Null with
   * `enteredUnit`.
   */
  readonly enteredQuantity: string | null
}

export interface Move {
  readonly id: string
  readonly kind: MoveKind
  readonly locationId: string
  /** The destination of a transfer; null otherwise. */
  readonly toLocationId: string | null
  readonly occurredOn: string
  readonly currency: string
  /** Null when the move changed no value, such as a transfer. */
  readonly journalId: string | null
  readonly reference: string | null
  readonly source: { readonly type: string; readonly id: string } | null
  /** For a reversal, the move it undoes. */
  readonly reversesMoveId: string | null
  readonly lines: readonly MoveLine[]
  readonly createdAt: string
}

/** One lot taken by an issue or transfer, with its quantity in the line's unit. */
export interface LotQuantity {
  readonly lotId: string
  readonly quantity: string
}

/**
 * A quantity of an item, in `unit` when given, otherwise in the item's base unit.
 * For an item with lots, name the lots with `lots`, or let the stock be picked.
 */
export interface QuantityLine {
  readonly itemId: string
  /** Required unless `lots` is given; when both are, it must equal their sum. */
  readonly quantity?: string
  /** One of the item's catalog units, or its base unit. Converted exactly to the base unit. */
  readonly unit?: string
  /** Take exactly these lots. Needs `allowExpired` for any lot past its expiry. */
  readonly lots?: readonly LotQuantity[]
  /** Pick the lots by this rule. Defaults to `fefo` for `lot_expiry` items and `fifo` for `lot` items. Expired lots are never picked. */
  readonly pick?: PickStrategy
  /** Lets `lots` include an expired lot. The move is audited with the lots taken. */
  readonly allowExpired?: boolean
}

interface MoveInputBase {
  /** Defaults to today. */
  readonly occurredOn?: string
  readonly reference?: string
  /** Reusing a key with the same request returns the original move. */
  readonly idempotencyKey: string
}

export interface ReceiveInput extends MoveInputBase {
  readonly locationId: string
  readonly lines: readonly {
    readonly itemId: string
    /** In `unit` when given, otherwise in the item's base unit. */
    readonly quantity: string
    /** One of the item's catalog units, or its base unit. Converted exactly to the base unit. */
    readonly unit?: string
    /** Per `unit` when given, otherwise per base unit. */
    readonly unitCost: Money
    /** The lot code, required for an item with lots. Receiving into an existing code adds to that lot. */
    readonly lot?: string
    /** The lot's last day of use, required for a `lot_expiry` item. */
    readonly expiresOn?: string
  }[]
  /** The account credited for the stock's value. Defaults to the `inventory.purchases_account_id` setting. */
  readonly creditAccountId?: string
}

export interface IssueInput extends MoveInputBase {
  readonly locationId: string
  readonly lines: readonly QuantityLine[]
  /** The account debited for the stock's cost. Defaults to the `inventory.cogs_account_id` setting. */
  readonly debitAccountId?: string
}

export interface TransferInput extends MoveInputBase {
  readonly fromLocationId: string
  readonly toLocationId: string
  readonly lines: readonly QuantityLine[]
}

export interface CountInput extends MoveInputBase {
  readonly locationId: string
  readonly lines: readonly {
    readonly itemId: string
    /** What is physically there, in `unit` when given, otherwise in the item's base unit. */
    readonly counted: string
    /** One of the item's catalog units, or its base unit. */
    readonly unit?: string
    /**
     * Needed only when stock is found for an item that has none on hand, so has no average cost.
     * Always per base unit, whatever `unit` is.
     */
    readonly unitCost?: Money
    /** The lot being counted, required for an item with lots. A lot not yet on the books is created. */
    readonly lot?: string
    /** The lot's last day of use, required for a `lot_expiry` item. */
    readonly expiresOn?: string
  }[]
}

export interface ListMovesFilter {
  readonly itemId?: string
  readonly locationId?: string
  readonly sourceType?: string
  readonly sourceId?: string
  readonly limit?: number
  readonly offset?: number
}

export interface StockLevelsFilter {
  readonly itemId?: string
  readonly locationId?: string
}

export interface SetTrackingInput {
  readonly itemId: string
  readonly tracking: Tracking
}

export interface StockByLotFilter {
  readonly itemId?: string
  readonly locationId?: string
  readonly lotId?: string
  /** Include lots with nothing left. Default false. */
  readonly includeEmpty?: boolean
}

/** One lot's quantity at one location. */
export interface LotStock {
  readonly itemId: string
  readonly lotId: string
  readonly code: string
  /** The lot's last day of use; null for an item without expiry. */
  readonly expiresOn: string | null
  readonly receivedOn: string
  readonly locationId: string
  /** Exact decimal string. */
  readonly quantity: string
  /** The lot's share of the item's value; never negative, and zero for a lot with nothing left. */
  readonly value: Money
  /** True when `expiresOn` is before today. */
  readonly expired: boolean
}

export interface InventoryAccountsConfig {
  /** The stock asset account. */
  readonly inventoryAccountId?: string
  /** Debited with the cost of stock sold. */
  readonly cogsAccountId?: string
  /** Takes count gains and losses. */
  readonly adjustmentAccountId?: string
  /** Credited when stock is received; for bills, the account the bill's posting rule debits. */
  readonly purchasesAccountId?: string
}

export interface InventoryModuleOptions {
  /**
   * Fallback accounts. The settings `inventory.asset_account_id`,
   * `inventory.cogs_account_id`, `inventory.adjustment_account_id` and
   * `inventory.purchases_account_id` take precedence.
   */
  readonly accounts?: InventoryAccountsConfig
  /**
   * Move stock when invoices and bills of tracked items post or are voided.
   * Default true. The location is the `inventory.default_location_id` setting.
   */
  readonly fromDocuments?: boolean
}

export interface InventoryIssue {
  readonly kind:
    | 'quantity_mismatch'
    | 'location_mismatch'
    | 'value_mismatch'
    | 'value_without_stock'
    | 'lot_mismatch'
    | 'lot_value_negative'
    | 'lot_value_without_stock'
    | 'ledger_mismatch'
  readonly entityId: string
  readonly message: string
}

export interface InventoryVerifyResult {
  readonly valid: boolean
  readonly itemsChecked: number
  readonly movesChecked: number
  readonly issues: readonly InventoryIssue[]
}
