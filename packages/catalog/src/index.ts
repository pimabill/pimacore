/**
 * Minimal products and services: code, unit, price, tax code.
 *
 * @module @pimacore/catalog
 */
export * from './operations'
export { catalogTables } from './schema'
export {
  type CatalogInternal,
  type CatalogService,
  catalog,
  catalogApi,
  createCatalogService,
} from './service'
export type * from './types'
