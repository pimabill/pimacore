/**
 * Stock by location at moving-average or FIFO cost: receipts, issues, transfers,
 * counts and reversals, each posted to the ledger, and kept in step with
 * invoices and bills of tracked items.
 *
 * @module @pimacore/inventory
 */
export { COSTING_LOCKED, COSTING_SETTING } from './costing'
export {
  EXPIRY_REQUIRED,
  INSUFFICIENT_STOCK,
  LOT_EXPIRED,
  LOT_EXPIRY_MISMATCH,
  LOT_REQUIRED,
  LOT_UNKNOWN,
  SHORTFALL_NOT_OPEN,
  SHORTFALL_REVERSED,
  SHORTFALL_WRITTEN_OFF,
  TRACKING_LOCKED,
} from './engine'
export {
  type InventoryInternal,
  inventoryApi,
  type LotExpiry,
  type SourcedIssue,
  type SourcedReceipt,
} from './internal'
export * from './operations'
export { QUANTITY_SCALE } from './quantity'
export * from './schema'
export { type InventoryService, inventory } from './service'
export type * from './types'
