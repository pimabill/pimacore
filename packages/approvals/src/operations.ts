import {
  type CommandContext,
  defineCommand,
  defineQuery,
  ErpError,
  knownErrorCodes,
  type Money,
  newId,
  type PublicOperations,
  s,
} from '@pimacore/core'
import { eligible, ruleCovers, tally } from './domain'
import {
  type ApprovalDecisionRow,
  type ApprovalRequestRow,
  ApprovalsStore,
  rowToRequest,
  rowToRule,
} from './store'
import type { ApprovalRequest, ApprovalRule } from './types'

const STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const
const DECISIONS = ['approve', 'reject'] as const
const entityType = () => s.string({ min: 1, max: 64 })
const entityId = () => s.string({ min: 1, max: 191 })
const note = () => s.string({ max: 2000 }).optional()

export const createApprovalRule = defineCommand({
  name: 'approvals.rule.create',
  permission: 'approvals.rules',
  description:
    'Set the approval rule for an entity type: the threshold at or above which approval is needed, how many approvers, and which roles may decide. The newest rule for a type is the one in force.',
  input: s.object({
    entityType: entityType(),
    threshold: s.money().nullable().optional(),
    approverCount: s.integer({ min: 1, max: 20 }),
    roles: s.array(s.string({ min: 1, max: 128 }), { max: 20 }),
  }),
  async handler(cx, input): Promise<ApprovalRule> {
    const threshold = input.threshold ?? null
    if (threshold?.isNegative()) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: 'An approval threshold cannot be negative.',
        fix: 'Pass a threshold of zero or more, or null to require approval for every amount.',
        details: { path: 'threshold' },
      })
    }
    const roles = [...new Set(input.roles)].sort()
    const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
    const now = cx.runtime.clock.now()
    const row = {
      tenant_id: store.tenantId,
      id: newId(now.getTime()),
      entity_type: input.entityType,
      threshold_minor: threshold === null ? null : threshold.amount,
      threshold_currency: threshold === null ? null : threshold.currency,
      approver_count: BigInt(input.approverCount),
      roles_json: JSON.stringify(roles),
      created_at: now.toISOString(),
    }
    await store.table('approval_rule').insert(row)
    cx.audit({
      action: 'approval.rule.created',
      entityType: 'approval_rule',
      entityId: row.id,
      changes: {
        entity_type: { from: null, to: row.entity_type },
        threshold_minor: { from: null, to: row.threshold_minor?.toString() ?? null },
        threshold_currency: { from: null, to: row.threshold_currency },
        approver_count: { from: null, to: row.approver_count.toString() },
        roles: { from: null, to: roles.join(',') },
      },
    })
    return rowToRule(row)
  },
})

async function openRequest(
  cx: CommandContext,
  input: { entityType: string; entityId: string; amount?: Money | undefined },
  decideVia: string | null,
): Promise<ApprovalRequest> {
  const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
  const latest = await store.latestRow(input.entityType, input.entityId)
  if (latest !== null && latest.status === 'pending') {
    throw new ErpError({
      code: knownErrorCodes.CONFLICT,
      message: `Approval request ${latest.id} is already pending for ${input.entityType} ${input.entityId}.`,
      fix: 'Wait for the pending request to be decided, or decide or cancel it first.',
      details: { requestId: latest.id },
    })
  }
  const amount = input.amount ?? null
  // With a rule in force, an amount below its threshold needs no decision.
  // With no rule, an explicit request still waits for one approver.
  const rule = await store.rule(input.entityType)
  const autoApprove = rule !== null && !ruleCovers(rule, amount)
  const now = cx.runtime.clock.now()
  const row: ApprovalRequestRow = {
    tenant_id: store.tenantId,
    id: newId(now.getTime()),
    entity_type: input.entityType,
    entity_id: input.entityId,
    status: autoApprove ? 'approved' : 'pending',
    requested_by: cx.ctx.actor.id,
    amount_minor: amount === null ? null : amount.amount,
    amount_currency: amount === null ? null : amount.currency,
    decide_via: decideVia,
    created_at: now.toISOString(),
  }
  await store.table('approval_request').insert(row)
  const action = autoApprove ? 'approval.granted' : 'approval.requested'
  cx.audit({
    action,
    entityType: 'approval_request',
    entityId: row.id,
    changes: {
      entity_type: { from: null, to: row.entity_type },
      entity_id: { from: null, to: row.entity_id },
      status: { from: null, to: row.status },
      requested_by: { from: null, to: row.requested_by },
      amount_minor: { from: null, to: row.amount_minor?.toString() ?? null },
      amount_currency: { from: null, to: row.amount_currency },
      decide_via: { from: null, to: row.decide_via },
    },
  })
  cx.emit({
    type: action,
    payload: {
      requestId: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      status: row.status,
      autoApproved: autoApprove,
    },
    aggregateType: 'approval_request',
    aggregateId: row.id,
  })
  return rowToRequest(row, [])
}

export const createApprovalRequest = defineCommand({
  name: 'approvals.request.create',
  permission: 'approvals.request',
  description:
    'Ask for approval of an entity, optionally for an amount. Below the rule threshold it is approved at once; otherwise it waits for decisions.',
  input: s.object({ entityType: entityType(), entityId: entityId(), amount: s.money().optional() }),
  handler: (cx, input) => openRequest(cx, input, null),
})

export const openOwnedApprovalRequest = defineCommand({
  name: 'approvals.request.open',
  permission: 'approvals.request',
  internal: true,
  description:
    'Open a request that the owning module decides through its own command (decideVia), so the entity is locked and moved in the same step.',
  input: s.object({
    entityType: entityType(),
    entityId: entityId(),
    amount: s.money().optional(),
    decideVia: s.string({ min: 1, max: 128 }),
  }),
  handler: (cx, input) => openRequest(cx, input, input.decideVia),
})

function refuseOwned(row: ApprovalRequestRow, action: string): void {
  if (row.decide_via === null) return
  throw new ErpError({
    code: knownErrorCodes.FORBIDDEN,
    message: `Approval request ${row.id} belongs to ${row.entity_type} ${row.entity_id} and is ${action} through ${row.decide_via}.`,
    fix: `Call ${row.decide_via} for ${row.entity_type} ${row.entity_id}; it locks the ${row.entity_type} and records the decision together.`,
    details: { requestId: row.id, decideVia: row.decide_via },
  })
}

async function decideRequest(
  cx: CommandContext,
  input: { requestId: string; decision: 'approve' | 'reject'; note?: string | undefined },
  owned: boolean,
): Promise<ApprovalRequest> {
  const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
  const row = await store.requestRow(input.requestId, true)
  if (!owned) refuseOwned(row, 'decided')
  if (row.status !== 'pending') {
    throw new ErpError({
      code: knownErrorCodes.CONFLICT,
      message: `Approval request ${row.id} is ${row.status} and cannot be decided.`,
      fix: 'Only a pending request can be decided. Raise a new request if the entity needs approval again.',
      details: { requestId: row.id, status: row.status },
    })
  }
  const actorId = cx.ctx.actor.id
  // Maker-checker: the requester never decides their own request.
  if (actorId === row.requested_by) {
    throw new ErpError({
      code: knownErrorCodes.FORBIDDEN,
      message: `Actor ${actorId} requested this approval and cannot decide it.`,
      fix: 'A different actor must decide this request.',
      details: { requestId: row.id, actorId },
    })
  }
  const rule = await store.rule(row.entity_type)
  if (!eligible(rule, cx.ctx.permissions)) {
    throw new ErpError({
      code: knownErrorCodes.FORBIDDEN,
      message: `Actor ${actorId} holds none of the roles allowed to decide (${rule?.roles.join(', ') ?? ''}).`,
      fix: 'Decide as an actor holding one of the rule roles.',
      details: { requestId: row.id, roles: rule?.roles ?? [] },
    })
  }
  const prior = await store.decisionRows(row.id)
  if (prior.some((d) => d.actor_id === actorId)) {
    throw new ErpError({
      code: knownErrorCodes.CONFLICT,
      message: `Actor ${actorId} has already decided request ${row.id}; approvers must be distinct.`,
      fix: 'Another approver must provide the remaining decisions.',
      details: { requestId: row.id, actorId },
    })
  }
  const now = cx.runtime.clock.now()
  const decisionRow: ApprovalDecisionRow = {
    tenant_id: store.tenantId,
    id: newId(now.getTime()),
    request_id: row.id,
    actor_id: actorId,
    decision: input.decision,
    note: input.note !== undefined && input.note.length > 0 ? input.note : null,
    created_at: now.toISOString(),
  }
  await store.table('approval_decision').insert(decisionRow)
  const status = tally(
    rule?.approverCount ?? 1,
    prior.filter((d) => d.decision === 'approve').length,
    input.decision,
  )
  if (status !== 'pending') {
    await store
      .table('approval_request')
      .update()
      .set({ status })
      .where('id', '=', row.id)
      .where('status', '=', 'pending')
      .execute()
  }
  cx.audit({
    action: input.decision === 'approve' ? 'approval.decided' : 'approval.rejected',
    entityType: 'approval_request',
    entityId: row.id,
    changes: {
      decision: { from: null, to: input.decision },
      actor_id: { from: null, to: actorId },
      status: { from: 'pending', to: status },
    },
  })
  if (status !== 'pending') {
    cx.emit({
      type: status === 'approved' ? 'approval.granted' : 'approval.rejected',
      payload: {
        requestId: row.id,
        entityType: row.entity_type,
        entityId: row.entity_id,
        status,
        decision: input.decision,
        actorId,
      },
      aggregateType: 'approval_request',
      aggregateId: row.id,
    })
  }
  return store.withDecisions({ ...row, status })
}

const decideInput = () => s.object({ requestId: s.id(), decision: s.enum(DECISIONS), note: note() })

export const decideApprovalRequest = defineCommand({
  name: 'approvals.request.decide',
  permission: 'approvals.decide',
  description:
    'Approve or reject a pending request. The requester cannot decide; each approver decides once; one rejection rejects. Requests owned by another module are decided through that module.',
  input: decideInput(),
  handler: (cx, input) => decideRequest(cx, input, false),
})

export const decideOwnedApprovalRequest = defineCommand({
  name: 'approvals.request.decide_owned',
  permission: 'approvals.decide',
  internal: true,
  description:
    'Decide a request on behalf of the module that owns it, inside that module’s command.',
  input: decideInput(),
  handler: (cx, input) => decideRequest(cx, input, true),
})

async function cancelRequest(
  cx: CommandContext,
  input: { requestId: string; reason: string },
  owned: boolean,
): Promise<ApprovalRequest> {
  const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
  const row = await store.requestRow(input.requestId, true)
  if (!owned) refuseOwned(row, 'cancelled')
  if (row.status !== 'pending') {
    cx.unchanged(`request is already ${row.status}`)
    return store.withDecisions(row)
  }
  await store
    .table('approval_request')
    .update()
    .set({ status: 'cancelled' })
    .where('id', '=', row.id)
    .where('status', '=', 'pending')
    .execute()
  cx.audit({
    action: 'approval.cancelled',
    entityType: 'approval_request',
    entityId: row.id,
    changes: {
      status: { from: 'pending', to: 'cancelled' },
      reason: { from: null, to: input.reason },
    },
  })
  cx.emit({
    type: 'approval.cancelled',
    payload: {
      requestId: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      reason: input.reason,
    },
    aggregateType: 'approval_request',
    aggregateId: row.id,
  })
  return store.withDecisions({ ...row, status: 'cancelled' })
}

const cancelInput = () => s.object({ requestId: s.id(), reason: s.string({ min: 1, max: 500 }) })

export const cancelApprovalRequest = defineCommand({
  name: 'approvals.request.cancel',
  permission: 'approvals.request',
  description: 'Withdraw a pending request. A request that is no longer pending is left as it is.',
  input: cancelInput(),
  handler: (cx, input) => cancelRequest(cx, input, false),
})

export const cancelOwnedApprovalRequest = defineCommand({
  name: 'approvals.request.cancel_owned',
  permission: 'approvals.request',
  internal: true,
  description: 'Withdraw a pending request on behalf of the module that owns it.',
  input: cancelInput(),
  handler: (cx, input) => cancelRequest(cx, input, true),
})

export const getApprovalRequest = defineQuery({
  name: 'approvals.request.get',
  permission: 'approvals.read',
  description: 'One approval request with its decisions.',
  input: s.object({ requestId: s.id() }),
  async handler(cx, input): Promise<ApprovalRequest> {
    const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
    return store.withDecisions(await store.requestRow(input.requestId))
  },
})

export const findApprovalRequest = defineQuery({
  name: 'approvals.request.find',
  permission: 'approvals.read',
  description: 'The latest approval request for an entity, or null when it has none.',
  input: s.object({ entityType: entityType(), entityId: entityId() }),
  async handler(cx, input): Promise<ApprovalRequest | null> {
    const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
    const row = await store.latestRow(input.entityType, input.entityId)
    return row === null ? null : store.withDecisions(row)
  },
})

export const listApprovalRequests = defineQuery({
  name: 'approvals.request.list',
  permission: 'approvals.read',
  description: 'Approval requests, newest first, optionally filtered by status and entity type.',
  input: s.object({
    status: s.enum(STATUSES).optional(),
    entityType: entityType().optional(),
    limit: s.integer({ min: 1, max: 500 }).optional(),
    offset: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<ApprovalRequest[]> {
    const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
    return store.list({ ...input, limit: input.limit ?? 100, offset: input.offset ?? 0 })
  },
})

export const listApprovalRules = defineQuery({
  name: 'approvals.rule.list',
  permission: 'approvals.read',
  description: 'Approval rules, newest first per entity type; the first for each type is in force.',
  input: s.object({ entityType: entityType().optional() }),
  async handler(cx, input): Promise<ApprovalRule[]> {
    const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
    return store.rules(input.entityType)
  },
})

export const approvalRequired = defineQuery({
  name: 'approvals.rule.applies',
  permission: 'approvals.read',
  description:
    'Whether the rule in force asks for approval of an amount: true at or above the threshold, for a rule without one, or for an amount in another currency.',
  input: s.object({ entityType: entityType(), amount: s.money().optional() }),
  async handler(cx, input): Promise<{ required: boolean; rule: ApprovalRule | null }> {
    const store = await ApprovalsStore.open(cx.runtime, cx.ctx)
    const rule = await store.rule(input.entityType)
    return { required: ruleCovers(rule, input.amount ?? null), rule }
  },
})

export const approvalsCommands = [
  createApprovalRule,
  createApprovalRequest,
  openOwnedApprovalRequest,
  decideApprovalRequest,
  decideOwnedApprovalRequest,
  cancelApprovalRequest,
  cancelOwnedApprovalRequest,
]

export const approvalsQueries = [
  getApprovalRequest,
  findApprovalRequest,
  listApprovalRequests,
  listApprovalRules,
  approvalRequired,
]

/** The approvals module's public operations by name, with their input and result types, for typed clients. */
export type ApprovalsOperations = PublicOperations<
  (typeof approvalsCommands)[number] | (typeof approvalsQueries)[number]
>
