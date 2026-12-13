import {
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  type Money,
  provide,
  token,
} from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import {
  approvalRequired,
  approvalsCommands,
  approvalsQueries,
  cancelApprovalRequest,
  cancelOwnedApprovalRequest,
  createApprovalRequest,
  createApprovalRule,
  decideApprovalRequest,
  decideOwnedApprovalRequest,
  findApprovalRequest,
  getApprovalRequest,
  listApprovalRequests,
  listApprovalRules,
  openOwnedApprovalRequest,
} from './operations'
import { approvalsTables } from './schema'
import type {
  ApprovalRequest,
  ApprovalRule,
  CreateApprovalRuleInput,
  ListApprovalRequestsFilter,
} from './types'

/** Maker-checker approvals. Every method runs a command or query. */
export interface ApprovalService {
  createRule(ctx: Ctx, input: CreateApprovalRuleInput): Promise<ApprovalRule>
  listRules(ctx: Ctx, entityType?: string): Promise<ApprovalRule[]>
  /** Whether the rule in force for `entityType` asks for approval of `amount`. */
  isRequired(ctx: Ctx, entityType: string, amount?: Money): Promise<boolean>
  request(ctx: Ctx, entityType: string, entityId: string, amount?: Money): Promise<ApprovalRequest>
  decide(
    ctx: Ctx,
    requestId: string,
    decision: 'approve' | 'reject',
    note?: string,
  ): Promise<ApprovalRequest>
  cancel(ctx: Ctx, requestId: string, reason: string): Promise<ApprovalRequest>
  get(ctx: Ctx, requestId: string): Promise<ApprovalRequest>
  /** Latest request for an entity, or null when none exists. */
  findForEntity(ctx: Ctx, entityType: string, entityId: string): Promise<ApprovalRequest | null>
  list(ctx: Ctx, filter?: ListApprovalRequestsFilter): Promise<ApprovalRequest[]>
}

/**
 * What other modules may call. A module that owns an entity opens requests
 * it decides itself (`decideVia` names its command), so the entity and the
 * request change together under the entity's lock.
 */
export interface ApprovalsInternal {
  isRequired(ctx: Ctx, entityType: string, amount: Money): Promise<boolean>
  open(
    ctx: Ctx,
    input: { entityType: string; entityId: string; amount?: Money; decideVia: string },
  ): Promise<ApprovalRequest>
  decide(
    ctx: Ctx,
    requestId: string,
    decision: 'approve' | 'reject',
    note?: string,
  ): Promise<ApprovalRequest>
  cancel(ctx: Ctx, requestId: string, reason: string): Promise<ApprovalRequest>
  latest(ctx: Ctx, entityType: string, entityId: string): Promise<ApprovalRequest | null>
}

export const approvalsApi = token<ApprovalsInternal>('approvals')

export function createApprovalsService(runtime: ModuleRuntime): ApprovalService {
  return {
    createRule: (ctx, input) => runtime.run(createApprovalRule, ctx, input),
    listRules: (ctx, entityType) =>
      runtime.run(listApprovalRules, ctx, entityType === undefined ? {} : { entityType }),
    isRequired: async (ctx, entityType, amount) =>
      (await runtime.run(approvalRequired, ctx, { entityType, amount })).required,
    request: (ctx, entityType, entityId, amount) =>
      runtime.run(createApprovalRequest, ctx, { entityType, entityId, amount }),
    decide: (ctx, requestId, decision, note) =>
      runtime.run(decideApprovalRequest, ctx, { requestId, decision, note }),
    cancel: (ctx, requestId, reason) =>
      runtime.run(cancelApprovalRequest, ctx, { requestId, reason }),
    get: (ctx, requestId) => runtime.run(getApprovalRequest, ctx, { requestId }),
    findForEntity: (ctx, entityType, entityId) =>
      runtime.run(findApprovalRequest, ctx, { entityType, entityId }),
    list: (ctx, filter = {}) => runtime.run(listApprovalRequests, ctx, filter),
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
    provides: [
      provide(approvalsApi, (runtime) => ({
        isRequired: async (ctx, entityType, amount) =>
          (await runtime.runInternal(approvalRequired, ctx, { entityType, amount })).required,
        open: (ctx, input) => runtime.runInternal(openOwnedApprovalRequest, ctx, input),
        decide: (ctx, requestId, decision, note) =>
          runtime.runInternal(decideOwnedApprovalRequest, ctx, { requestId, decision, note }),
        cancel: (ctx, requestId, reason) =>
          runtime.runInternal(cancelOwnedApprovalRequest, ctx, { requestId, reason }),
        latest: (ctx, entityType, entityId) =>
          runtime.runInternal(findApprovalRequest, ctx, { entityType, entityId }),
      })),
    ],
    commands: approvalsCommands,
    queries: approvalsQueries,
    emits: ['approval.requested', 'approval.granted', 'approval.rejected', 'approval.cancelled'],
    listensTo: [],
    permissions: ['approvals.read', 'approvals.request', 'approvals.decide', 'approvals.rules'],
  })
}
