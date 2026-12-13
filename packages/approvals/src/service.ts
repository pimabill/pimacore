import {
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  Money,
  newId,
} from '@pimacore/core'
import {
  engineForKind,
  exclusiveLock,
  type Kysely,
  kyselyFor,
  scopedTable,
  tableMigrations,
  toBigIntValue,
  toNullableBigInt,
  toNullableString,
} from '@pimacore/storage'
import { approvalsTables } from './schema'

export interface ApprovalRule {
  readonly id: string
  readonly entityType: string
  /** No approval below this amount. Null means approval is always required. */
  readonly threshold: Money | null
  readonly approverCount: number
  readonly roles: readonly string[]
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
  readonly decisions: readonly ApprovalDecision[]
}

export interface CreateApprovalRuleInput {
  readonly entityType: string
  readonly threshold?: Money | null
  readonly approverCount: number
  /** Permission names; any one grants eligibility to decide. Empty means anyone with approvals.decide. */
  readonly roles: readonly string[]
}

export interface ApprovalService {
  createRule(ctx: Ctx, input: CreateApprovalRuleInput): Promise<ApprovalRule>
  request(ctx: Ctx, entityType: string, entityId: string, amount?: Money): Promise<ApprovalRequest>
  decide(
    ctx: Ctx,
    requestId: string,
    decision: 'approve' | 'reject',
    note?: string,
  ): Promise<ApprovalRequest>
  get(ctx: Ctx, requestId: string): Promise<ApprovalRequest>
  /** Latest request for an entity, or null when none exists. */
  findForEntity(ctx: Ctx, entityType: string, entityId: string): Promise<ApprovalRequest | null>
}

export interface ApprovalRuleRow {
  tenant_id: string
  id: string
  entity_type: string
  threshold_minor: bigint | null
  threshold_currency: string | null
  approver_count: bigint
  roles_json: string
  created_at: string
}

export interface ApprovalRequestRow {
  tenant_id: string
  id: string
  entity_type: string
  entity_id: string
  status: string
  requested_by: string
  amount_minor: bigint | null
  amount_currency: string | null
  created_at: string
}

export interface ApprovalDecisionRow {
  tenant_id: string
  id: string
  request_id: string
  actor_id: string
  decision: string
  note: string | null
  created_at: string
}

export interface ApprovalsDatabase {
  approval_rule: ApprovalRuleRow
  approval_request: ApprovalRequestRow
  approval_decision: ApprovalDecisionRow
}

function rowToRule(row: ApprovalRuleRow): ApprovalRule {
  const thresholdMinor = toNullableBigInt(row.threshold_minor)
  const thresholdCurrency = toNullableString(row.threshold_currency)
  return {
    id: row.id,
    entityType: row.entity_type,
    threshold:
      thresholdMinor === null || thresholdCurrency === null
        ? null
        : Money.of(thresholdMinor, thresholdCurrency),
    approverCount: Number(toBigIntValue(row.approver_count)),
    roles: JSON.parse(row.roles_json) as string[],
  }
}

function rowToRequest(
  row: ApprovalRequestRow,
  decisions: readonly ApprovalDecision[],
): ApprovalRequest {
  const amountMinor = toNullableBigInt(row.amount_minor)
  const amountCurrency = toNullableString(row.amount_currency)
  return {
    id: row.id,
    tenantId: row.tenant_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    status: row.status as ApprovalStatus,
    requestedBy: row.requested_by,
    amount:
      amountMinor === null || amountCurrency === null
        ? null
        : Money.of(amountMinor, amountCurrency),
    decisions,
  }
}

export function createApprovalsService(runtime: ModuleRuntime): ApprovalService {
  const engine = engineForKind(runtime.dialect)

  const dbOf = async (ctx: Ctx): Promise<{ db: Kysely<ApprovalsDatabase>; tenantId: string }> => {
    const scoped = await runtime.resolveDb(ctx)
    return { db: kyselyFor<ApprovalsDatabase>(scoped, engine), tenantId: scoped.tenantId }
  }

  async function latestRule(
    db: Kysely<ApprovalsDatabase>,
    tenantId: string,
    entityType: string,
  ): Promise<ApprovalRuleRow | null> {
    const row = await scopedTable(db, tenantId, 'approval_rule')
      .select()
      .where('entity_type', '=', entityType)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  async function decisionsOf(
    db: Kysely<ApprovalsDatabase>,
    tenantId: string,
    requestId: string,
  ): Promise<ApprovalDecisionRow[]> {
    return scopedTable(db, tenantId, 'approval_decision')
      .select()
      .where('request_id', '=', requestId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  /**
   * Load a request. `forUpdate` row-locks it: `decide` counts prior decisions
   * and must serialise with concurrent deciders, or two approvals that each
   * see zero priors leave a two-approver request pending forever.
   */
  async function loadRequestRow(
    db: Kysely<ApprovalsDatabase>,
    tenantId: string,
    requestId: string,
    forUpdate = false,
  ): Promise<ApprovalRequestRow> {
    const query = scopedTable(db, tenantId, 'approval_request').select().where('id', '=', requestId)
    const row = await (forUpdate ? exclusiveLock(query, engine) : query).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Approval request ${requestId} does not exist for this tenant.`,
        fix: 'Correct the request id, or raise a new request.',
        details: { requestId },
      })
    }
    return row
  }

  async function toRequest(
    db: Kysely<ApprovalsDatabase>,
    tenantId: string,
    row: ApprovalRequestRow,
  ): Promise<ApprovalRequest> {
    const decisions = (await decisionsOf(db, tenantId, row.id)).map((d) => ({
      actorId: d.actor_id,
      decision: d.decision as ApprovalDecision['decision'],
      note: toNullableString(d.note),
      at: d.created_at,
    }))
    return rowToRequest(row, decisions)
  }

  async function latestRequestRow(
    db: Kysely<ApprovalsDatabase>,
    tenantId: string,
    entityType: string,
    entityId: string,
  ): Promise<ApprovalRequestRow | null> {
    const row = await scopedTable(db, tenantId, 'approval_request')
      .select()
      .where('entity_type', '=', entityType)
      .where('entity_id', '=', entityId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  return {
    async createRule(ctx: Ctx, input: CreateApprovalRuleInput): Promise<ApprovalRule> {
      assertPermission(ctx, 'approvals.rules')
      if (input.entityType.trim().length === 0) {
        throw invalidInput('An approval rule needs a non-empty entity type.')
      }
      if (!Number.isInteger(input.approverCount) || input.approverCount < 1) {
        throw invalidInput(
          `Approver count must be a positive integer, received ${input.approverCount}.`,
        )
      }
      const threshold = input.threshold ?? null
      if (threshold?.isNegative()) {
        throw invalidInput('An approval threshold cannot be negative.')
      }
      const roles = [...new Set(input.roles.map((r) => r.trim()).filter((r) => r.length > 0))]
      const { db, tenantId } = await dbOf(ctx)
      const row: ApprovalRuleRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        entity_type: input.entityType.trim(),
        threshold_minor: threshold === null ? null : threshold.amount,
        threshold_currency: threshold === null ? null : threshold.currency,
        approver_count: BigInt(input.approverCount),
        roles_json: JSON.stringify(roles),
        created_at: runtime.clock.now().toISOString(),
      }
      await scopedTable(db, tenantId, 'approval_rule').insert(row)
      await runtime.audit(ctx, {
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

    async request(
      ctx: Ctx,
      entityType: string,
      entityId: string,
      amount?: Money,
    ): Promise<ApprovalRequest> {
      assertPermission(ctx, 'approvals.request')
      if (entityType.trim().length === 0 || entityId.trim().length === 0) {
        throw invalidInput('An approval request needs an entity type and id.')
      }
      const { db, tenantId } = await dbOf(ctx)
      const latest = await latestRequestRow(db, tenantId, entityType, entityId)
      if (latest !== null && latest.status === 'pending') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Approval request ${latest.id} is already pending for ${entityType} ${entityId}.`,
          fix: 'Wait for the pending request to be decided, or decide it first.',
          details: { requestId: latest.id },
        })
      }
      const ruleRow = await latestRule(db, tenantId, entityType)
      const rule = ruleRow === null ? null : rowToRule(ruleRow)
      const autoApprove =
        rule !== null &&
        rule.threshold !== null &&
        amount !== undefined &&
        amount.currency === rule.threshold.currency &&
        amount.compare(rule.threshold) < 0
      const row: ApprovalRequestRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        entity_type: entityType.trim(),
        entity_id: entityId.trim(),
        status: autoApprove ? 'approved' : 'pending',
        requested_by: ctx.actor.id,
        amount_minor: amount === undefined ? null : amount.amount,
        amount_currency: amount === undefined ? null : amount.currency,
        created_at: runtime.clock.now().toISOString(),
      }
      await scopedTable(db, tenantId, 'approval_request').insert(row)
      await runtime.audit(ctx, {
        action: autoApprove ? 'approval.granted' : 'approval.requested',
        entityType: 'approval_request',
        entityId: row.id,
        changes: {
          entity_type: { from: null, to: row.entity_type },
          entity_id: { from: null, to: row.entity_id },
          status: { from: null, to: row.status },
          requested_by: { from: null, to: row.requested_by },
          amount_minor: { from: null, to: row.amount_minor?.toString() ?? null },
          amount_currency: { from: null, to: row.amount_currency },
        },
      })
      await runtime.outbox(ctx, {
        type: autoApprove ? 'approval.granted' : 'approval.requested',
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
    },

    async decide(
      ctx: Ctx,
      requestId: string,
      decision: 'approve' | 'reject',
      note?: string,
    ): Promise<ApprovalRequest> {
      assertPermission(ctx, 'approvals.decide')
      if (decision !== 'approve' && decision !== 'reject') {
        throw invalidInput(`Decision must be approve or reject, received ${decision}.`)
      }
      const { db, tenantId } = await dbOf(ctx)
      const row = await loadRequestRow(db, tenantId, requestId, true)
      if (row.status !== 'pending') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Approval request ${requestId} is ${row.status} and cannot be decided.`,
          fix: 'Only a pending request can be decided.',
          details: { requestId, status: row.status },
        })
      }
      // Maker-checker: the requester never decides their own request.
      if (ctx.actor.id === row.requested_by) {
        throw new ErpError({
          code: knownErrorCodes.FORBIDDEN,
          message: `Actor ${ctx.actor.id} requested this approval and cannot decide it.`,
          fix: 'A different actor with approvals.decide must decide this request.',
          details: { requestId, actorId: ctx.actor.id },
        })
      }
      const ruleRow = await latestRule(db, tenantId, row.entity_type)
      const rule = ruleRow === null ? null : rowToRule(ruleRow)
      if (rule !== null && rule.roles.length > 0) {
        const eligible = rule.roles.some((role) => ctx.permissions?.has(role))
        if (!eligible) {
          throw new ErpError({
            code: knownErrorCodes.FORBIDDEN,
            message: `Actor ${ctx.actor.id} holds none of the roles required to decide (${rule.roles.join(', ')}).`,
            fix: 'Decide as an actor holding one of the rule roles.',
            details: { requestId, roles: rule.roles },
          })
        }
      }
      const prior = await decisionsOf(db, tenantId, requestId)
      if (prior.some((d) => d.actor_id === ctx.actor.id)) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Actor ${ctx.actor.id} has already decided request ${requestId}; approvers must be distinct.`,
          fix: 'Another approver must provide the remaining decisions.',
          details: { requestId, actorId: ctx.actor.id },
        })
      }

      const decisionRow: ApprovalDecisionRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        request_id: requestId,
        actor_id: ctx.actor.id,
        decision,
        note: note?.trim() ? note.trim() : null,
        created_at: runtime.clock.now().toISOString(),
      }
      await scopedTable(db, tenantId, 'approval_decision').insert(decisionRow)

      const approverCount = rule?.approverCount ?? 1
      const approvals =
        prior.filter((d) => d.decision === 'approve').length + (decision === 'approve' ? 1 : 0)
      const newStatus: ApprovalStatus =
        decision === 'reject' ? 'rejected' : approvals >= approverCount ? 'approved' : 'pending'
      if (newStatus !== 'pending') {
        await scopedTable(db, tenantId, 'approval_request')
          .update()
          .set({ status: newStatus })
          .where('id', '=', requestId)
          .where('status', '=', 'pending')
          .execute()
      }
      const action =
        newStatus === 'approved'
          ? 'approval.granted'
          : newStatus === 'rejected'
            ? 'approval.rejected'
            : 'approval.requested'
      await runtime.audit(ctx, {
        action: decision === 'approve' ? 'approval.decided' : 'approval.rejected',
        entityType: 'approval_request',
        entityId: requestId,
        changes: {
          decision: { from: null, to: decision },
          actor_id: { from: null, to: ctx.actor.id },
          status: { from: 'pending', to: newStatus },
        },
      })
      await runtime.outbox(ctx, {
        type: action,
        payload: {
          requestId,
          entityType: row.entity_type,
          entityId: row.entity_id,
          status: newStatus,
          decision,
          actorId: ctx.actor.id,
        },
        aggregateType: 'approval_request',
        aggregateId: requestId,
      })
      return toRequest(db, tenantId, { ...row, status: newStatus })
    },

    async get(ctx: Ctx, requestId: string): Promise<ApprovalRequest> {
      assertPermission(ctx, 'approvals.read')
      const { db, tenantId } = await dbOf(ctx)
      return toRequest(db, tenantId, await loadRequestRow(db, tenantId, requestId))
    },

    async findForEntity(
      ctx: Ctx,
      entityType: string,
      entityId: string,
    ): Promise<ApprovalRequest | null> {
      assertPermission(ctx, 'approvals.read')
      const { db, tenantId } = await dbOf(ctx)
      const row = await latestRequestRow(db, tenantId, entityType, entityId)
      if (row === null) return null
      return toRequest(db, tenantId, row)
    },
  }
}

export function approvals(): ModuleManifest<{
  approvals: (runtime: ModuleRuntime) => ApprovalService
}> {
  return defineModule({
    id: 'approvals',
    version: '0.1.0',
    tables: approvalsTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: approvalsTables.flatMap((def) => tableMigrations(def)),
    services: { approvals: createApprovalsService },
    emits: ['approval.requested', 'approval.granted', 'approval.rejected'],
    listensTo: [],
    permissions: ['approvals.read', 'approvals.request', 'approvals.decide', 'approvals.rules'],
  })
}
