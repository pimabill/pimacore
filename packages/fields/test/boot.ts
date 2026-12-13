import { audit } from '@pimacore/audit'
import type { Ctx, Erp, SqlExecutor } from '@pimacore/core'
import { createKysely } from '@pimacore/storage'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { fields } from '../src/index'
import type { FieldsDatabase } from '../src/store'

export type FieldsModule = ReturnType<typeof fields>
export type AuditModule = ReturnType<typeof audit>

export interface BootedFields {
  readonly executor: SqlExecutor
  readonly erp: Erp<readonly [AuditModule, FieldsModule]>
  readonly rawDb: ReturnType<typeof createKysely<FieldsDatabase>>
}

export async function boot(): Promise<BootedFields> {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit(), fields()] })
  return { executor: db.executor, erp, rawDb: createKysely<FieldsDatabase>(db.executor, 'sqlite') }
}

export function fieldsCtx(
  tenantId: string,
  permissions: readonly string[] = [
    'fields.read',
    'fields.write',
    'fields.define',
    'audit.read',
    'audit.verify',
    'audit.export',
  ],
): Ctx {
  return {
    tenantId,
    actor: { id: 'u_tester', type: 'user', displayName: 'Tester' },
    permissions: new Set(permissions),
  }
}
