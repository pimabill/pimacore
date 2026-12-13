/**
 * Maker-checker rules, thresholds, approver counts and decisions.
 *
 * @module @pimacore/approvals
 */
export { ruleCovers } from './domain'
export * from './operations'
export * from './schema'
export {
  type ApprovalService,
  type ApprovalsInternal,
  approvals,
  approvalsApi,
  createApprovalsService,
} from './service'
export type * from './types'
