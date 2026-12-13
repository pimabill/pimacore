import type { Money } from '@pimacore/core'

export interface ApprovalRule {
  readonly id: string
  readonly entityType: string
  /** No approval below this amount. Null means approval is always required. */
  readonly threshold: Money | null
  readonly approverCount: number
  /** Permission names; holding any one makes an actor eligible to decide. Empty means anyone. */
  readonly roles: readonly string[]
  readonly createdAt: string
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'

export interface ApprovalDecision {
  readonly actorId: string
  readonly decision: 'approve' | 'reject'
  readonly note: string | null
  readonly at: string
}

export interface ApprovalRequest {
  readonly id: string
  readonly tenantId: string
  readonly entityType: string
  readonly entityId: string
  readonly status: ApprovalStatus
  readonly requestedBy: string
  readonly amount: Money | null
  /**
   * The command that decides this request, when the module that owns the
   * entity decides it (documents use `documents.document.approve`). Null
   * means `approvals.request.decide` decides it.
   */
  readonly decideVia: string | null
  readonly decisions: readonly ApprovalDecision[]
  readonly createdAt: string
}

export interface CreateApprovalRuleInput {
  readonly entityType: string
  readonly threshold?: Money | null
  readonly approverCount: number
  /** Permission names; any one grants eligibility to decide. Empty means anyone with the deciding permission. */
  readonly roles: readonly string[]
}

export interface ListApprovalRequestsFilter {
  readonly status?: ApprovalStatus
  readonly entityType?: string
  readonly limit?: number
  readonly offset?: number
}
