import { audit } from '@pimacore/audit'
import type { Actor, Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { type ApprovalService, approvals } from '../src/index'

export type ApprovalsModule = ReturnType<typeof approvals>
export type AuditModule = ReturnType<typeof audit>

export interface BootedApprovals {
  readonly executor: SqlExecutor
  readonly erp: Erp<readonly [AuditModule, ApprovalsModule]>
  readonly approvals: ApprovalService
}

export async function bootApprovals(): Promise<BootedApprovals> {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit(), approvals()] })
  return { executor: db.executor, erp, approvals: erp.approvals }
}

export const APPROVALS_PERMISSIONS: readonly string[] = [
  'approvals.read',
  'approvals.request',
  'approvals.decide',
  'approvals.rules',
  'audit.read',
  'audit.verify',
  'audit.export',
]

export function approvalsCtx(
  actorId = 'u_requester',
  permissions: readonly string[] = APPROVALS_PERMISSIONS,
  tenantId = 't_conf',
): Ctx {
  const actor: Actor = { id: actorId, type: 'user', displayName: actorId }
  return { tenantId, actor, permissions: new Set(permissions) }
}
