import { approvals } from '@pimacore/approvals'
import { audit } from '@pimacore/audit'
import { catalog } from '@pimacore/catalog'
import type { Actor, Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { documents } from '@pimacore/documents'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import { settings } from '@pimacore/settings'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { type PaymentService, payments } from '../src/index'

export type PaymentsModule = ReturnType<typeof payments>
export type DocumentsModule = ReturnType<typeof documents>
export type LedgerModule = ReturnType<typeof ledger>
export type PartiesModule = ReturnType<typeof parties>
export type CatalogModule = ReturnType<typeof catalog>
export type ApprovalsModule = ReturnType<typeof approvals>
export type SettingsModule = ReturnType<typeof settings>
export type AuditModule = ReturnType<typeof audit>

export type PaymentsErpModules = readonly [
  AuditModule,
  PartiesModule,
  CatalogModule,
  ApprovalsModule,
  LedgerModule,
  DocumentsModule,
  SettingsModule,
  PaymentsModule,
]

export interface BootedPayments {
  readonly executor: SqlExecutor
  readonly erp: Erp<PaymentsErpModules>
  readonly payments: PaymentService
}

/** The full module set, in install order. Shared by SQLite and live-engine boots. */
export function buildPaymentsModules(): PaymentsErpModules {
  return [
    audit(),
    parties(),
    catalog(),
    approvals(),
    ledger(),
    documents(),
    settings(),
    payments(),
  ] as const
}

export async function bootPayments(): Promise<BootedPayments> {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: buildPaymentsModules() })
  return { executor: db.executor, erp, payments: erp.payments }
}

export const PAYMENTS_PERMISSIONS: readonly string[] = [
  'payments.read',
  'payments.write',
  'payments.allocate',
  'documents.read',
  'documents.write',
  'documents.submit',
  'documents.post',
  'documents.void',
  'documents.approve',
  'parties.read',
  'parties.write',
  'catalog.read',
  'catalog.write',
  'approvals.read',
  'approvals.request',
  'approvals.decide',
  'approvals.rules',
  'settings.read',
  'settings.write',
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

export function paymentsCtx(
  actorId = 'u_tester',
  permissions: readonly string[] = PAYMENTS_PERMISSIONS,
  tenantId = 't_conf',
): Ctx {
  const actor: Actor = { id: actorId, type: 'user', displayName: actorId }
  return { tenantId, actor, permissions: new Set(permissions) }
}
