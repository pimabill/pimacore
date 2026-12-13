import type { Ctx, Erp, ErpConfigInput, SqlExecutor } from '@pimacore/core'
import { createKysely, type Kysely } from '@pimacore/storage'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { audit } from '../src/index'
import type { AuditDatabase } from '../src/store'

export interface BootedAudit {
  readonly executor: SqlExecutor
  readonly erp: Erp<readonly [ReturnType<typeof audit>]>
  readonly rawDb: Kysely<AuditDatabase>
}

export async function boot(config?: ErpConfigInput): Promise<BootedAudit> {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit()], ...(config === undefined ? {} : { config }) })
  return { executor: db.executor, erp, rawDb: createKysely<AuditDatabase>(db.executor, 'sqlite') }
}

export function auditCtx(
  tenantId: string,
  permissions: readonly string[] = ['audit.read', 'audit.write', 'audit.verify', 'audit.export'],
): Ctx {
  return {
    tenantId,
    actor: { id: 'u_tester', type: 'user', displayName: 'Tester' },
    permissions: new Set(permissions),
  }
}
