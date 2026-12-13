import { approvals } from '@pimacore/approvals'
import { audit } from '@pimacore/audit'
import { catalog } from '@pimacore/catalog'
import type { Actor, Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { type DocumentService, documents } from '../src/index'

export type DocumentsModule = ReturnType<typeof documents>
export type LedgerModule = ReturnType<typeof ledger>
export type PartiesModule = ReturnType<typeof parties>
export type CatalogModule = ReturnType<typeof catalog>
export type ApprovalsModule = ReturnType<typeof approvals>
export type AuditModule = ReturnType<typeof audit>

export interface BootedDocuments {
  readonly executor: SqlExecutor
  readonly erp: Erp<
    readonly [
      AuditModule,
      PartiesModule,
      CatalogModule,
      ApprovalsModule,
      LedgerModule,
      DocumentsModule,
    ]
  >
  readonly documents: DocumentService
}

export async function bootDocuments(): Promise<BootedDocuments> {
  const db = openSqlite()
  const erp = await bootErp({
    db,
    modules: [audit(), parties(), catalog(), approvals(), ledger(), documents()],
  })
  return { executor: db.executor, erp, documents: erp.documents }
}

export const DOCUMENTS_PERMISSIONS: readonly string[] = [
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

export function documentsCtx(
  actorId = 'u_tester',
  permissions: readonly string[] = DOCUMENTS_PERMISSIONS,
  tenantId = 't_conf',
): Ctx {
  const actor: Actor = { id: actorId, type: 'user', displayName: actorId }
  return { tenantId, actor, permissions: new Set(permissions) }
}
