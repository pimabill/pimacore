import { type Ctx, ErpError, knownErrorCodes, type ModuleRuntime, Money } from '@pimacore/core'
import {
  engineForKind,
  exclusiveLock,
  type Kysely,
  kyselyFor,
  scopedTable,
  toBigIntValue,
  toNullableBigInt,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import type {
  ApprovalDecision,
  ApprovalRequest,
  ApprovalRule,
  ApprovalStatus,
  ListApprovalRequestsFilter,
} from './types'

/** Typed access to the approval tables for one tenant. Not part of the public API. */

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
  decide_via: string | null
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

const iso = (value: string): string => toNullableIso(value) ?? value

const moneyOrNull = (minor: unknown, currency: unknown): Money | null => {
  const amount = toNullableBigInt(minor)
  const code = toNullableString(currency)
  return amount === null || code === null ? null : Money.of(amount, code)
}

export function rowToRule(row: ApprovalRuleRow): ApprovalRule {
  return {
    id: row.id,
    entityType: row.entity_type,
    threshold: moneyOrNull(row.threshold_minor, row.threshold_currency),
    approverCount: Number(toBigIntValue(row.approver_count)),
    roles: JSON.parse(row.roles_json) as string[],
    createdAt: iso(row.created_at),
  }
}

export function rowToDecision(row: ApprovalDecisionRow): ApprovalDecision {
  return {
    actorId: row.actor_id,
    decision: row.decision as ApprovalDecision['decision'],
    note: toNullableString(row.note),
    at: iso(row.created_at),
  }
}

export function rowToRequest(
  row: ApprovalRequestRow,
  decisions: readonly ApprovalDecision[],
): ApprovalRequest {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    status: row.status as ApprovalStatus,
    requestedBy: row.requested_by,
    amount: moneyOrNull(row.amount_minor, row.amount_currency),
    decideVia: toNullableString(row.decide_via),
    decisions,
    createdAt: iso(row.created_at),
  }
}

export class ApprovalsStore {
  constructor(
    readonly db: Kysely<ApprovalsDatabase>,
    readonly tenantId: string,
    readonly runtime: ModuleRuntime,
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<ApprovalsStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new ApprovalsStore(
      kyselyFor<ApprovalsDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
      runtime,
    )
  }

  table<T extends keyof ApprovalsDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  /** The rule in force for an entity type: the most recently created one. */
  async rule(entityType: string): Promise<ApprovalRule | null> {
    const row = await this.table('approval_rule')
      .select()
      .where('entity_type', '=', entityType)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    return row === undefined ? null : rowToRule(row)
  }

  async rules(entityType: string | undefined): Promise<ApprovalRule[]> {
    let query = this.table('approval_rule')
      .select()
      .orderBy('entity_type', 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
    if (entityType !== undefined) query = query.where('entity_type', '=', entityType)
    return (await query.execute()).map(rowToRule)
  }

  async decisionRows(requestId: string): Promise<ApprovalDecisionRow[]> {
    return this.table('approval_decision')
      .select()
      .where('request_id', '=', requestId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  /**
   * Load a request. `lock` row-locks it: deciding counts prior decisions
   * and must serialise with concurrent deciders, or two approvals that each
   * see zero priors leave a two-approver request pending forever.
   */
  async requestRow(requestId: string, lock = false): Promise<ApprovalRequestRow> {
    const query = this.table('approval_request').select().where('id', '=', requestId)
    const row = await (lock
      ? exclusiveLock(query, engineForKind(this.runtime.dialect))
      : query
    ).executeTakeFirst()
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

  async latestRow(entityType: string, entityId: string): Promise<ApprovalRequestRow | null> {
    const row = await this.table('approval_request')
      .select()
      .where('entity_type', '=', entityType)
      .where('entity_id', '=', entityId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  async withDecisions(row: ApprovalRequestRow): Promise<ApprovalRequest> {
    return rowToRequest(row, (await this.decisionRows(row.id)).map(rowToDecision))
  }

  async list(
    filter: ListApprovalRequestsFilter & { limit: number; offset: number },
  ): Promise<ApprovalRequest[]> {
    let query = this.table('approval_request')
      .select()
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(filter.limit)
      .offset(filter.offset)
    if (filter.status !== undefined) query = query.where('status', '=', filter.status)
    if (filter.entityType !== undefined) query = query.where('entity_type', '=', filter.entityType)
    const rows = await query.execute()
    if (rows.length === 0) return []
    const decisions = await this.table('approval_decision')
      .select()
      .where(
        'request_id',
        'in',
        rows.map((row) => row.id),
      )
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
    const byRequest = new Map<string, ApprovalDecision[]>()
    for (const row of decisions) {
      const list = byRequest.get(row.request_id) ?? []
      list.push(rowToDecision(row))
      byRequest.set(row.request_id, list)
    }
    return rows.map((row) => rowToRequest(row, byRequest.get(row.id) ?? []))
  }
}
