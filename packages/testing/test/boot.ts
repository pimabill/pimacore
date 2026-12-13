import { audit } from '@pimacore/audit'
import { type Ctx, type Erp, FixedClock, type SqlExecutor } from '@pimacore/core'
import { ledger } from '@pimacore/ledger'
import { bootErp, openSqlite, type TestDatabase } from '@pimacore/test-kit'

export type AuditModule = ReturnType<typeof audit>
export type LedgerModule = ReturnType<typeof ledger>
export type ConformanceErp = Erp<readonly [AuditModule, LedgerModule]>

/** Vectors never depend on wall-clock time; the conformance clock is fixed. */
export const conformanceClock = new FixedClock('2026-06-15T12:00:00.000Z')

export const CONFORMANCE_PERMISSIONS: readonly string[] = [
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

export function conformanceCtx(tenantId = 't_conf'): Ctx {
  return {
    tenantId,
    actor: { id: 'u_conformance', type: 'user', displayName: 'Conformance' },
    permissions: new Set(CONFORMANCE_PERMISSIONS),
  }
}

/** Boot audit + ledger on any test database, in the full or guardless profile. */
export async function bootConformance(db: TestDatabase, guards = true): Promise<ConformanceErp> {
  return bootErp({
    db,
    modules: [audit(), ledger()],
    clock: conformanceClock,
    config: { profile: guards ? 'full' : 'guardless' },
  })
}

export async function bootSqlite(
  guards = true,
): Promise<{ executor: SqlExecutor; erp: ConformanceErp }> {
  const db = openSqlite()
  return { executor: db.executor, erp: await bootConformance(db, guards) }
}
