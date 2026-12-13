import type { Money } from '@pimacore/core'
import type { ApprovalRule, ApprovalStatus } from './types'

/**
 * Whether a rule asks for approval of an amount. No rule means no approval
 * is required. A rule without a threshold covers every amount. An amount
 * in a currency other than the threshold's cannot be compared, so it is
 * covered: the safe answer for money that cannot be measured is to ask.
 */
export function ruleCovers(rule: ApprovalRule | null, amount: Money | null): boolean {
  if (rule === null) return false
  if (rule.threshold === null || amount === null) return true
  if (amount.currency !== rule.threshold.currency) return true
  return amount.compare(rule.threshold) >= 0
}

/** The status a request reaches once `decision` is added to `approvalsSoFar` prior approvals. */
export function tally(
  approverCount: number,
  approvalsSoFar: number,
  decision: 'approve' | 'reject',
): ApprovalStatus {
  if (decision === 'reject') return 'rejected'
  return approvalsSoFar + 1 >= approverCount ? 'approved' : 'pending'
}

/** An actor may decide when the rule names no roles or the actor holds one of them. */
export function eligible(
  rule: ApprovalRule | null,
  permissions: ReadonlySet<string> | undefined,
): boolean {
  if (rule === null || rule.roles.length === 0) return true
  return rule.roles.some((role) => permissions?.has(role) === true)
}
