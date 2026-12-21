/**
 * Multi-level bills of materials: versioned recipes with one active version
 * per item, components in any of their units, scrap allowances, cycle
 * detection at any depth, and exact explosion into raw needs, and production
 * orders that turn components into finished goods with the cost carried over.
 *
 * @module @pimacore/manufacturing
 */
export { BOM_CYCLE } from './graph'
export * from './operations'
export * from './production'
export * from './schema'
export { type ManufacturingService, manufacturing } from './service'
export type * from './types'
