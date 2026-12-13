import { audit } from '@pimacore/audit'
import type { Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { type PartyService, parties } from '../src/index'

export type PartiesModule = ReturnType<typeof parties>
export type AuditModule = ReturnType<typeof audit>

export interface BootedParties {
  readonly executor: SqlExecutor
  readonly erp: Erp<readonly [AuditModule, PartiesModule]>
  readonly parties: PartyService
}

export async function bootParties(): Promise<BootedParties> {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit(), parties()] })
  return { executor: db.executor, erp, parties: erp.parties }
}

export const PARTIES_PERMISSIONS: readonly string[] = [
  'parties.read',
  'parties.write',
  'audit.read',
  'audit.verify',
  'audit.export',
]

export function partiesCtx(
  tenantId = 't_conf',
  permissions: readonly string[] = PARTIES_PERMISSIONS,
): Ctx {
  return {
    tenantId,
    actor: { id: 'u_tester', type: 'user', displayName: 'Tester' },
    permissions: new Set(permissions),
  }
}
