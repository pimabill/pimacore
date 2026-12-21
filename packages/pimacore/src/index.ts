/**
 * The umbrella package: `npm install pimacore` and one import path.
 * Subpaths exist for tree-shaking; the documented entry is this file.
 */

import { audit } from '@pimacore/audit'
import {
  type CreateErpOptions,
  createErp as createCoreErp,
  type Erp,
  invalidInput,
  type ModuleManifest,
  type SqlExecutor,
  UNKNOWN_DIALECT_FIX,
} from '@pimacore/core'
import { fields } from '@pimacore/fields'
import {
  createOutboxPort,
  createSequencePort,
  engineForKind,
  kernelMigrations,
  type MigrationReport,
  migrationsFromModules,
  runMigrations,
} from '@pimacore/storage'

export type * from '@pimacore/approvals'
export { approvals } from '@pimacore/approvals'
export type * from '@pimacore/audit'
export { audit } from '@pimacore/audit'
export type * from '@pimacore/catalog'
export { catalog } from '@pimacore/catalog'
// `@pimacore/audit` also names a type `AuditAppendInput` (its hash-input
// shape). The umbrella resolves the collision to the core port contract;
// the audit-shaped one stays available from `@pimacore/audit` directly.
export type { AuditAppendInput } from '@pimacore/core'
export * from '@pimacore/core'
export type * from '@pimacore/documents'
export { documents } from '@pimacore/documents'
export type * from '@pimacore/fields'
export { fields } from '@pimacore/fields'
export type * from '@pimacore/inventory'
export { INSUFFICIENT_STOCK, inventory } from '@pimacore/inventory'
export type * from '@pimacore/ledger'
export { ledger } from '@pimacore/ledger'
export type * from '@pimacore/manufacturing'
export { BOM_CYCLE, manufacturing } from '@pimacore/manufacturing'
export type * from '@pimacore/parties'
export { parties } from '@pimacore/parties'
export type * from '@pimacore/payments'
export { payments } from '@pimacore/payments'
export type * from '@pimacore/settings'
export { settings } from '@pimacore/settings'
export type {
  MigrationReport,
  OutboxRelay,
  OutboxRelayOptions,
  OutboxRelayRun,
} from '@pimacore/storage'
export {
  createKysely,
  createOutboxPort,
  createOutboxRelay,
  createSequencePort,
  engineForKind,
  kernelMigrations,
  migrationsFromModules,
  mysqlExecutor,
  mysqlPoolTransactions,
  nodeSqliteExecutor,
  nodeSqliteTransactions,
  outboxMigrations,
  pgClientTransactions,
  pgExecutor,
  pgPoolTransactions,
  prismaTransactions,
  rollbackMigrations,
  runMigrations,
  sqliteExecutor,
  sqliteTransactions,
} from '@pimacore/storage'

/**
 * Every built-in module's public operations by name, with input and result
 * types: the type argument for `createClient` in `@pimacore/client`. Add your
 * packs' operation types with `&`.
 */
export type PimaCoreOperations = import('@pimacore/approvals').ApprovalsOperations &
  import('@pimacore/audit').AuditOperations &
  import('@pimacore/catalog').CatalogOperations &
  import('@pimacore/documents').DocumentsOperations &
  import('@pimacore/fields').FieldsOperations &
  import('@pimacore/inventory').InventoryOperations &
  import('@pimacore/ledger').LedgerOperations &
  import('@pimacore/manufacturing').ManufacturingOperations &
  import('@pimacore/parties').PartiesOperations &
  import('@pimacore/payments').PaymentsOperations &
  import('@pimacore/settings').SettingsOperations

export type AuditModule = ReturnType<typeof audit>
export type FieldsModule = ReturnType<typeof fields>

/**
 * Core's options minus the ports the umbrella wires itself. The guards
 * profile is `config.profile` (`full` | `guardless`), applied by `migrate()`.
 */
export type UmbrellaCreateErpOptions<M extends readonly ModuleManifest[]> = Omit<
  CreateErpOptions<M>,
  'outbox' | 'sequences'
>

/** An `Erp` plus `migrate()`: applies the outbox table and every module's migrations. */
export type UmbrellaErp<M extends readonly ModuleManifest[]> = Omit<
  Erp<readonly [AuditModule, FieldsModule, ...M]>,
  'withTx'
> & {
  /** Rebind to a host transaction. The returned handle keeps `migrate()`. */
  withTx(executor: SqlExecutor): UmbrellaErp<M>
  /**
   * Apply pending migrations on the default executor (also on `withTx`
   * handles — migrations never run inside a host transaction by accident):
   * the kernel tables, then every module's steps, compiled for
   * `config.profile`. Pass a schema name for schema-per-tenant placement.
   */
  migrate(schema?: string): Promise<MigrationReport>
}

/**
 * Create the kernel with the mandatory modules installed for you: `audit()`
 * and `fields()` are added when absent, and the outbox writer is wired from
 * `@pimacore/storage`. Prefer this over `@pimacore/core`'s `createErp`
 * unless you are composing the kernel manually.
 */
export async function createErp<const M extends readonly ModuleManifest[]>(
  options: UmbrellaCreateErpOptions<M>,
): Promise<UmbrellaErp<M>> {
  const dialect = options.dialect ?? options.db.dialect
  if (dialect === undefined) {
    throw invalidInput(
      'createErp cannot tell which SQL dialect the executor speaks.',
      undefined,
      UNKNOWN_DIALECT_FIX,
    )
  }
  const hasAudit = options.modules.some((module) => module.id === 'audit')
  const hasFields = options.modules.some((module) => module.id === 'fields')
  const finalModules: readonly ModuleManifest[] = [
    ...(hasAudit ? [] : [audit()]),
    ...(hasFields ? [] : [fields()]),
    ...options.modules,
  ]

  const core = await createCoreErp({
    db: options.db,
    // Runtime order/validation happens inside core; the cast only narrows
    // the service typing back to the umbrella tuple below.
    modules: finalModules as unknown as M,
    dialect,
    outbox: createOutboxPort(engineForKind(dialect)),
    sequences: createSequencePort(),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.tenancy === undefined ? {} : { tenancy: options.tenancy }),
    ...(options.config === undefined ? {} : { config: options.config }),
    ...(options.transactions === undefined ? {} : { transactions: options.transactions }),
    ...(options.outsideTransaction === undefined
      ? {}
      : { outsideTransaction: options.outsideTransaction }),
  })

  const guards = (options.config?.profile ?? 'full') !== 'guardless'
  const migrate = async (schema?: string): Promise<MigrationReport> =>
    runMigrations(
      options.db,
      engineForKind(dialect),
      [...kernelMigrations(), ...migrationsFromModules(core.modules)],
      {
        guards,
        ...(schema === undefined ? {} : { schema }),
        ...(options.clock === undefined ? {} : { clock: options.clock }),
      },
    )

  const attach = (erp: Erp<M>): UmbrellaErp<M> =>
    ({
      ...erp,
      migrate,
      withTx: (executor: SqlExecutor) => attach(erp.withTx(executor)),
    }) as UmbrellaErp<M>

  return attach(core)
}
