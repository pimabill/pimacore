import { type Ctx, invalidInput, type ModuleRuntime, type SqlExecutor } from '@pimacore/core'
import {
  engineForKind,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  sql,
  toBigIntValue,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import {
  type AuditActorType,
  type AuditAnchor,
  type AuditEvent,
  type AuditPartition,
  type FieldChange,
  merkleRoot,
} from './types'

/** Typed access to the audit tables for one tenant. Not part of the public API. */

export interface AuditEventRow {
  tenant_id: string
  seq: bigint
  id: string
  actor_id: string
  actor_type: string
  action: string
  entity_type: string
  entity_id: string
  changes: string
  request_id: string | null
  at: string
  hash: string
  prev_hash: string | null
}

export interface AuditAnchorRow {
  tenant_id: string
  from_seq: bigint
  to_seq: bigint
  root_hash: string
  created_at: string
  sink_ref: string | null
}

export interface AuditPartitionRow {
  tenant_id: string
  month: string
  event_count: bigint
  created_at: string
}

export interface AuditDatabase {
  audit_event: AuditEventRow
  audit_anchor: AuditAnchorRow
  audit_partition: AuditPartitionRow
}

/** The sequence that numbers a tenant's audit events, starting at 1. */
export const AUDIT_SEQUENCE = 'audit.event'

export function rowToEvent(row: AuditEventRow): AuditEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    seq: Number(toBigIntValue(row.seq)),
    actorId: row.actor_id,
    actorType: row.actor_type as AuditActorType,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    changes: JSON.parse(row.changes) as Record<string, FieldChange>,
    requestId: toNullableString(row.request_id),
    at: toNullableIso(row.at) ?? '',
    hash: row.hash,
    prevHash: toNullableString(row.prev_hash),
  }
}

export function rowToAnchor(row: AuditAnchorRow): AuditAnchor {
  return {
    tenantId: row.tenant_id,
    fromSeq: Number(toBigIntValue(row.from_seq)),
    toSeq: Number(toBigIntValue(row.to_seq)),
    rootHash: row.root_hash,
    createdAt: toNullableIso(row.created_at) ?? '',
    sinkRef: toNullableString(row.sink_ref),
  }
}

export function rowToPartition(row: AuditPartitionRow): AuditPartition {
  return {
    tenantId: row.tenant_id,
    month: row.month,
    eventCount: toBigIntValue(row.event_count),
    createdAt: toNullableIso(row.created_at) ?? '',
  }
}

export interface SeqRange {
  readonly from: number
  readonly to: number
}

export class AuditStore {
  constructor(
    readonly db: Kysely<AuditDatabase>,
    readonly tenantId: string,
    readonly executor: SqlExecutor,
    readonly runtime: ModuleRuntime,
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<AuditStore> {
    const scoped = await runtime.resolveDb(ctx)
    const db = kyselyFor<AuditDatabase>(scoped, engineForKind(runtime.dialect))
    return new AuditStore(db, scoped.tenantId, scoped.executor, runtime)
  }

  table<T extends keyof AuditDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  async events(range?: SeqRange): Promise<AuditEventRow[]> {
    let builder = this.table('audit_event').select()
    if (range !== undefined) {
      builder = builder.where('seq', '>=', BigInt(range.from)).where('seq', '<=', BigInt(range.to))
    }
    return builder.orderBy('seq', 'asc').execute()
  }

  async event(seq: number): Promise<AuditEventRow | undefined> {
    return this.table('audit_event').select().where('seq', '=', BigInt(seq)).executeTakeFirst()
  }

  async latestEvent(): Promise<AuditEventRow | undefined> {
    return this.table('audit_event').select().orderBy('seq', 'desc').limit(1).executeTakeFirst()
  }

  async timeline(entityType: string, entityId: string): Promise<AuditEventRow[]> {
    return this.table('audit_event')
      .select()
      .where('entity_type', '=', entityType)
      .where('entity_id', '=', entityId)
      .orderBy('seq', 'asc')
      .execute()
  }

  async insertEvent(row: Omit<AuditEventRow, 'tenant_id'>): Promise<void> {
    await this.table('audit_event').insert(row)
  }

  async anchors(): Promise<AuditAnchorRow[]> {
    return this.table('audit_anchor').select().orderBy('from_seq', 'asc').execute()
  }

  async lastAnchoredSeq(): Promise<number> {
    const last = await this.table('audit_anchor')
      .select()
      .orderBy('to_seq', 'desc')
      .limit(1)
      .executeTakeFirst()
    return last === undefined ? 0 : Number(toBigIntValue(last.to_seq))
  }

  /**
   * Anchor every event after the last anchor, up to `upToSeq`: store the
   * Merkle root of their hashes. Returns null when there is nothing new.
   */
  async anchor(upToSeq: number | undefined): Promise<AuditAnchor | null> {
    const fromSeq = (await this.lastAnchoredSeq()) + 1
    let builder = this.table('audit_event').select().where('seq', '>=', BigInt(fromSeq))
    if (upToSeq !== undefined) builder = builder.where('seq', '<=', BigInt(upToSeq))
    const rows = await builder.orderBy('seq', 'asc').execute()
    const last = rows[rows.length - 1]
    if (last === undefined) return null
    for (const [index, row] of rows.entries()) {
      const expected = fromSeq + index
      if (Number(toBigIntValue(row.seq)) !== expected) {
        throw invalidInput(
          `Cannot anchor across a gap: expected seq ${expected}, found ${String(row.seq)}.`,
          { expected, found: row.seq.toString() },
          'Run audit verify to find the gap; a trail with missing events cannot be anchored.',
        )
      }
    }
    const anchor: AuditAnchorRow = {
      tenant_id: this.tenantId,
      from_seq: BigInt(fromSeq),
      to_seq: toBigIntValue(last.seq),
      root_hash: merkleRoot(rows.map((row) => row.hash)),
      created_at: this.runtime.clock.now().toISOString(),
      sink_ref: null,
    }
    await this.table('audit_anchor').insert(anchor)
    return rowToAnchor(anchor)
  }

  /** Count the event against its month, creating the partition row on first use. */
  async touchPartition(atIso: string): Promise<void> {
    const partitions = this.table('audit_partition')
    const month = atIso.slice(0, 7)
    const existing = await partitions.select().where('month', '=', month).executeTakeFirst()
    if (existing === undefined) {
      const inserted = await insertToleratingUnique(
        this.executor,
        this.runtime.dialect,
        async () => {
          await partitions.insert({ month, event_count: 1n, created_at: atIso })
        },
      )
      if (inserted) return
    }
    await partitions
      .update()
      .set({ event_count: sql<bigint>`event_count + 1` })
      .where('month', '=', month)
      .execute()
  }

  async partitions(): Promise<AuditPartitionRow[]> {
    return this.table('audit_partition').select().orderBy('month', 'asc').execute()
  }
}
