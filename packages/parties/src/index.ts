/**
 * Customers, suppliers and employees: one party, many roles.
 *
 * @module @pimacore/parties
 */
export * from './operations'
export { partiesTables } from './schema'
export {
  createPartiesService,
  type PartiesInternal,
  type PartyService,
  parties,
  partiesApi,
} from './service'
export type * from './types'
