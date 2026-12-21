import { audit } from '@pimacore/audit'
import type { Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { parties } from '@pimacore/parties'
import { bootErp, openSqlite, type TestDatabase } from '@pimacore/test-kit'
import { type CatalogService, catalog } from '../src/index'

export type CatalogModule = ReturnType<typeof catalog>
export type PartiesModule = ReturnType<typeof parties>
export type AuditModule = ReturnType<typeof audit>

export interface BootedCatalog {
  readonly executor: SqlExecutor
  readonly erp: Erp<readonly [AuditModule, PartiesModule, CatalogModule]>
  readonly catalog: CatalogService
}

export async function bootCatalog(db: TestDatabase = openSqlite()): Promise<BootedCatalog> {
  const erp = await bootErp({ db, modules: [audit(), parties(), catalog()] })
  return { executor: db.executor, erp, catalog: erp.catalog }
}

export const CATALOG_PERMISSIONS: readonly string[] = [
  'catalog.read',
  'catalog.write',
  'parties.read',
  'parties.write',
  'audit.read',
  'audit.verify',
  'audit.export',
]

export function catalogCtx(
  tenantId = 't_conf',
  permissions: readonly string[] = CATALOG_PERMISSIONS,
): Ctx {
  return {
    tenantId,
    actor: { id: 'u_tester', type: 'user', displayName: 'Tester' },
    permissions: new Set(permissions),
  }
}
