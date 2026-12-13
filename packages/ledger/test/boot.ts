import { audit } from '@pimacore/audit'
import type { Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { createKysely } from '@pimacore/storage'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { ledger } from '../src/index'
import type { LedgerDatabase } from '../src/store'

export type LedgerModule = ReturnType<typeof ledger>
export type AuditModule = ReturnType<typeof audit>

export interface BootedLedger {
  readonly executor: SqlExecutor
  readonly erp: Erp<readonly [AuditModule, LedgerModule]>
  readonly rawDb: ReturnType<typeof createKysely<LedgerDatabase>>
}

export async function boot(): Promise<BootedLedger> {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit(), ledger()] })
  return { executor: db.executor, erp, rawDb: createKysely<LedgerDatabase>(db.executor, 'sqlite') }
}

export const LEDGER_PERMISSIONS: readonly string[] = [
  'ledger.read',
  'ledger.post',
  'ledger.reverse',
  'ledger.account.write',
  'ledger.period.write',
  'ledger.period.close',
  'ledger.period.reopen',
  'audit.read',
  'audit.verify',
  'audit.export',
]

export function ledgerCtx(
  tenantId: string,
  permissions: readonly string[] = LEDGER_PERMISSIONS,
): Ctx {
  return {
    tenantId,
    actor: { id: 'u_tester', type: 'user', displayName: 'Tester' },
    permissions: new Set(permissions),
  }
}
