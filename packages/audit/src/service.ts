import {
  auditSinkToken,
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  provide,
} from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import {
  anchorTrail,
  auditCommands,
  auditQueries,
  createAuditSink,
  entityTimeline,
  exportEvents,
  listPartitions,
  recordEvent,
  verifyAudit,
} from './operations'
import { auditTables } from './schema'
import type { AuditAnchor, AuditEvent, AuditPartition, FieldChange, VerifyResult } from './types'

export interface AuditRecordInput {
  readonly action: string
  readonly entityType: string
  readonly entityId: string
  readonly changes: Readonly<Record<string, FieldChange>>
}

export interface SeqRangeInput {
  readonly from: number
  readonly to: number
}

/**
 * The audit trail's public surface. Built-in modules write to it through the
 * kernel; hosts add events for their own entities with `record`.
 */
export interface AuditService {
  /** Record an event for one of your own entities. Needs `audit.write`. */
  record(ctx: Ctx, input: AuditRecordInput): Promise<AuditEvent>
  verify(ctx: Ctx, range?: SeqRangeInput): Promise<VerifyResult>
  timeline(ctx: Ctx, entityType: string, entityId: string): Promise<AuditEvent[]>
  exportEvents(ctx: Ctx, range?: SeqRangeInput): Promise<AuditEvent[]>
  anchor(ctx: Ctx, upToSeq?: number): Promise<AuditAnchor | null>
  partitions(ctx: Ctx): Promise<AuditPartition[]>
}

export function createAuditService(runtime: ModuleRuntime): AuditService {
  const withRange = (range: SeqRangeInput | undefined) => (range === undefined ? {} : { range })
  return {
    record: (ctx, input) => runtime.run(recordEvent, ctx, input),
    verify: (ctx, range) => runtime.run(verifyAudit, ctx, withRange(range)),
    timeline: (ctx, entityType, entityId) =>
      runtime.run(entityTimeline, ctx, { entityType, entityId }),
    exportEvents: (ctx, range) => runtime.run(exportEvents, ctx, withRange(range)),
    anchor: (ctx, upToSeq) =>
      runtime.run(anchorTrail, ctx, upToSeq === undefined ? {} : { upToSeq }),
    partitions: (ctx) => runtime.run(listPartitions, ctx, {}),
  }
}

export function audit(): ModuleManifest<{
  audit: (runtime: ModuleRuntime) => AuditService
}> {
  return defineModule({
    id: 'audit',
    version: '0.1.0',
    tables: auditTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: auditTables.flatMap((def) => tableMigrations(def)),
    services: { audit: createAuditService },
    provides: [provide(auditSinkToken, createAuditSink)],
    commands: auditCommands,
    queries: auditQueries,
    emits: [],
    listensTo: [],
    permissions: ['audit.read', 'audit.write', 'audit.verify', 'audit.export'],
  })
}
