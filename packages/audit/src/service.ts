import {
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  newId,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  sql,
  tableMigrations,
  toBigIntValue,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import { auditTables } from './schema'
import {
  type AuditActorType,
  type AuditAnchor,
  type AuditEvent,
  type AuditPartition,
  type FieldChange,
  hashEvent,
  merkleRoot,
  normaliseForAudit,
  type VerifyResult,
} from './types'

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

export interface AuditCounterRow {
  tenant_id: string
  last_seq: bigint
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
  audit_counter: AuditCounterRow
  audit_partition: AuditPartitionRow
}

export interface AuditAppendServiceInput {
  readonly action: string
  readonly entityType: string
  readonly entityId: string
  readonly changes: Readonly<Record<string, FieldChange>>
}

export interface AuditService {
  append(ctx: Ctx, input: AuditAppendServiceInput): Promise<AuditEvent>
  verify(ctx: Ctx, range?: { from: number; to: number }): Promise<VerifyResult>
  timeline(ctx: Ctx, entityType: string, entityId: string): Promise<AuditEvent[]>
  exportEvents(ctx: Ctx, range?: { from: number; to: number }): Promise<AuditEvent[]>
  anchor(ctx: Ctx, upToSeq?: number): Promise<AuditAnchor | null>
  partitions(ctx: Ctx): Promise<AuditPartition[]>
}

function rowToEvent(row: AuditEventRow): AuditEvent {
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

function rowToAnchor(row: AuditAnchorRow): AuditAnchor {
  return {
    tenantId: row.tenant_id,
    fromSeq: Number(toBigIntValue(row.from_seq)),
    toSeq: Number(toBigIntValue(row.to_seq)),
    rootHash: row.root_hash,
    createdAt: toNullableIso(row.created_at) ?? '',
    sinkRef: toNullableString(row.sink_ref),
  }
}

export function createAuditService(runtime: ModuleRuntime): AuditService {
  const engine = engineForKind(runtime.dialect)
  const mode = runtime.config.audit.mode

  const dbOf = async (
    ctx: Ctx,
  ): Promise<{ db: Kysely<AuditDatabase>; tenantId: string; executor: SqlExecutor }> => {
    const scoped = await runtime.resolveDb(ctx)
    return {
      db: kyselyFor<AuditDatabase>(scoped, engine),
      tenantId: scoped.tenantId,
      executor: scoped.executor,
    }
  }

  /** Allocate the next per-tenant sequence inside the caller's transaction. */
  async function nextSeq(
    db: Kysely<AuditDatabase>,
    executor: SqlExecutor,
    tenantId: string,
  ): Promise<number> {
    const counters = scopedTable(db, tenantId, 'audit_counter')
    const existing = await counters.select().executeTakeFirst()
    if (existing === undefined) {
      await insertToleratingUnique(executor, runtime.dialect, async () => {
        await counters.insert({ last_seq: 0n })
      })
    }
    await counters.update().set({ last_seq: sql<bigint>`last_seq + 1` }).execute()
    const after = await counters.select().executeTakeFirst()
    if (after === undefined) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: 'Audit sequence row vanished mid-allocation.',
        fix: 'Retry the whole transaction.',
        retryable: true,
      })
    }
    return Number(toBigIntValue(after.last_seq))
  }

  async function lastAnchorToSeq(db: Kysely<AuditDatabase>, tenantId: string): Promise<number> {
    const anchors = scopedTable(db, tenantId, 'audit_anchor')
    const last = await anchors.select().orderBy('to_seq', 'desc').limit(1).executeTakeFirst()
    return last === undefined ? 0 : Number(toBigIntValue(last.to_seq))
  }

  async function anchorInternal(
    db: Kysely<AuditDatabase>,
    tenantId: string,
    upToSeq: number | undefined,
  ): Promise<AuditAnchor | null> {
    const fromSeq = (await lastAnchorToSeq(db, tenantId)) + 1
    const events = scopedTable(db, tenantId, 'audit_event')
    let builder = events.select().where('seq', '>=', BigInt(fromSeq))
    if (upToSeq !== undefined) builder = builder.where('seq', '<=', BigInt(upToSeq))
    const rows = await builder.orderBy('seq', 'asc').execute()
    if (rows.length === 0) return null
    for (const [index, row] of rows.entries()) {
      const expected = fromSeq + index
      if (Number(toBigIntValue(row.seq)) !== expected) {
        throw invalidInput(
          `Cannot anchor across a gap: expected seq ${expected}, found ${String(row.seq)}.`,
          { expected, found: row.seq.toString() },
        )
      }
    }
    const last = rows[rows.length - 1]
    const anchor: AuditAnchorRow = {
      tenant_id: tenantId,
      from_seq: BigInt(fromSeq),
      to_seq: toBigIntValue(last?.seq ?? '0'),
      root_hash: merkleRoot(rows.map((row) => row.hash)),
      created_at: runtime.clock.now().toISOString(),
      sink_ref: null,
    }
    await scopedTable(db, tenantId, 'audit_anchor').insert(anchor)
    return rowToAnchor(anchor)
  }

  async function touchPartition(
    db: Kysely<AuditDatabase>,
    executor: SqlExecutor,
    tenantId: string,
    atIso: string,
  ): Promise<void> {
    const partitions = scopedTable(db, tenantId, 'audit_partition')
    const month = atIso.slice(0, 7)
    const existing = await partitions.select().where('month', '=', month).executeTakeFirst()
    if (existing === undefined) {
      const inserted = await insertToleratingUnique(executor, runtime.dialect, async () => {
        await partitions.insert({ month, event_count: 1n, created_at: atIso })
      })
      if (inserted) return
    }
    await partitions
      .update()
      .set({ event_count: sql<bigint>`event_count + 1` })
      .where('month', '=', month)
      .execute()
  }

  const service: AuditService = {
    async append(ctx: Ctx, input: AuditAppendServiceInput): Promise<AuditEvent> {
      const { db, tenantId, executor } = await dbOf(ctx)
      const seq = await nextSeq(db, executor, tenantId)

      let prevHash: string | null = null
      if (mode === 'chained') {
        const previous = await scopedTable(db, tenantId, 'audit_event')
          .select()
          .orderBy('seq', 'desc')
          .limit(1)
          .executeTakeFirst()
        prevHash = previous?.hash ?? null
      }

      const normalised = normaliseForAudit(input.changes) as Record<string, FieldChange>
      const redacted =
        runtime.config.audit.redact === undefined
          ? normalised
          : (normaliseForAudit(runtime.config.audit.redact(normalised)) as Record<
              string,
              FieldChange
            >)

      const at = runtime.clock.now().toISOString()
      const id = newId(runtime.clock.now().getTime())
      const hashInput = {
        tenantId,
        seq,
        id,
        actorId: ctx.actor.id,
        actorType: ctx.actor.type,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId,
        changes: redacted,
        requestId: ctx.requestId ?? null,
        at,
        prevHash,
      }
      const hash = hashEvent(hashInput)
      await scopedTable(db, tenantId, 'audit_event').insert({
        seq: BigInt(seq),
        id,
        actor_id: ctx.actor.id,
        actor_type: ctx.actor.type,
        action: input.action,
        entity_type: input.entityType,
        entity_id: input.entityId,
        changes: JSON.stringify(redacted),
        request_id: ctx.requestId ?? null,
        at,
        hash,
        prev_hash: prevHash,
      })
      await touchPartition(db, executor, tenantId, at)

      if (mode === 'anchored') {
        const anchoredTo = await lastAnchorToSeq(db, tenantId)
        if (seq - anchoredTo >= runtime.config.audit.anchorEvery) {
          await anchorInternal(db, tenantId, seq)
        }
      }
      return rowToEvent({
        tenant_id: tenantId,
        seq: BigInt(seq),
        id,
        actor_id: ctx.actor.id,
        actor_type: ctx.actor.type,
        action: input.action,
        entity_type: input.entityType,
        entity_id: input.entityId,
        changes: JSON.stringify(redacted),
        request_id: ctx.requestId ?? null,
        at,
        hash,
        prev_hash: prevHash,
      })
    },

    async verify(ctx: Ctx, range?: { from: number; to: number }): Promise<VerifyResult> {
      assertPermission(ctx, 'audit.verify')
      const { db, tenantId } = await dbOf(ctx)
      const events = scopedTable(db, tenantId, 'audit_event')
      let builder = events.select()
      if (range !== undefined) {
        builder = builder
          .where('seq', '>=', BigInt(range.from))
          .where('seq', '<=', BigInt(range.to))
      }
      const rows = await builder.orderBy('seq', 'asc').execute()
      // Sequences start at 1 and the counter records the last one issued, so
      // the expected range is known independently of the rows that remain:
      // deleting the oldest or newest events is a gap, not a shorter trail.
      const counter = await scopedTable(db, tenantId, 'audit_counter').select().executeTakeFirst()
      const lastIssued = counter === undefined ? 0 : Number(toBigIntValue(counter.last_seq))
      const from = range?.from ?? 1
      const to = Math.min(range?.to ?? lastIssued, lastIssued)

      let expectedPrev: string | null = null
      if (mode === 'chained' && from > 1) {
        const previous = await events
          .select()
          .where('seq', '=', BigInt(from - 1))
          .executeTakeFirst()
        if (previous === undefined) {
          return {
            valid: false,
            brokenAt: from,
            reason: `missing seq ${from - 1} before range start`,
          }
        }
        expectedPrev = previous.hash
      }

      for (const [index, row] of rows.entries()) {
        const seq = Number(toBigIntValue(row.seq))
        if (seq !== from + index) {
          return {
            valid: false,
            brokenAt: from + index,
            reason: `sequence gap: expected ${from + index}, found ${seq}`,
          }
        }
        if (mode === 'chained' && row.prev_hash !== expectedPrev) {
          return { valid: false, brokenAt: seq, reason: 'prev_hash link broken' }
        }
        const recomputed = hashEvent({
          tenantId,
          seq,
          id: row.id,
          actorId: row.actor_id,
          actorType: row.actor_type as AuditActorType,
          action: row.action,
          entityType: row.entity_type,
          entityId: row.entity_id,
          changes: JSON.parse(row.changes) as Record<string, FieldChange>,
          requestId: row.request_id,
          at: toNullableIso(row.at) ?? row.at,
          prevHash: toNullableString(row.prev_hash),
        })
        if (recomputed !== row.hash) {
          return { valid: false, brokenAt: seq, reason: 'event hash mismatch (row altered)' }
        }
        expectedPrev = row.hash
      }
      const expectedCount = Math.max(to - from + 1, 0)
      if (rows.length > expectedCount) {
        return {
          valid: false,
          brokenAt: to + 1,
          reason: `event seq ${to + 1} exists beyond the last issued seq ${lastIssued} (counter altered)`,
        }
      }
      if (rows.length < expectedCount) {
        const missing = from + rows.length
        return {
          valid: false,
          brokenAt: missing,
          reason: `sequence gap: events ${missing}-${to} are missing (last issued seq is ${lastIssued})`,
        }
      }

      if (mode === 'anchored') {
        // Anchors tile the trail from seq 1 with no holes; a deleted anchor
        // row shows up as a discontinuity.
        const allAnchors = (
          await scopedTable(db, tenantId, 'audit_anchor')
            .select()
            .orderBy('from_seq', 'asc')
            .execute()
        ).map(rowToAnchor)
        let nextFrom = 1
        for (const anchor of allAnchors) {
          if (anchor.fromSeq !== nextFrom) {
            return {
              valid: false,
              brokenAt: nextFrom,
              reason: `anchor gap: expected an anchor starting at seq ${nextFrom}, found ${anchor.fromSeq}`,
            }
          }
          nextFrom = anchor.toSeq + 1
        }
        const anchors = allAnchors.filter((anchor) => anchor.toSeq >= from && anchor.fromSeq <= to)
        for (const anchor of anchors) {
          const covered = await events
            .select()
            .where('seq', '>=', BigInt(anchor.fromSeq))
            .where('seq', '<=', BigInt(anchor.toSeq))
            .orderBy('seq', 'asc')
            .execute()
          if (covered.length !== anchor.toSeq - anchor.fromSeq + 1) {
            return {
              valid: false,
              brokenAt: anchor.fromSeq + covered.length,
              reason: `anchor ${anchor.fromSeq}-${anchor.toSeq} covers ${covered.length} events, expected ${anchor.toSeq - anchor.fromSeq + 1}`,
            }
          }
          const root = merkleRoot(covered.map((row) => row.hash))
          if (root !== anchor.rootHash) {
            return { valid: false, brokenAt: anchor.toSeq, reason: 'anchor root mismatch' }
          }
        }
      }
      return { valid: true }
    },

    async timeline(ctx: Ctx, entityType: string, entityId: string): Promise<AuditEvent[]> {
      assertPermission(ctx, 'audit.read')
      const { db, tenantId } = await dbOf(ctx)
      const rows = await scopedTable(db, tenantId, 'audit_event')
        .select()
        .where('entity_type', '=', entityType)
        .where('entity_id', '=', entityId)
        .orderBy('seq', 'asc')
        .execute()
      return rows.map(rowToEvent)
    },

    async exportEvents(ctx: Ctx, range?: { from: number; to: number }): Promise<AuditEvent[]> {
      assertPermission(ctx, 'audit.export')
      const { db, tenantId } = await dbOf(ctx)
      let builder = scopedTable(db, tenantId, 'audit_event').select()
      if (range !== undefined) {
        builder = builder
          .where('seq', '>=', BigInt(range.from))
          .where('seq', '<=', BigInt(range.to))
      }
      const rows = await builder.orderBy('seq', 'asc').execute()
      return rows.map(rowToEvent)
    },

    async anchor(ctx: Ctx, upToSeq?: number): Promise<AuditAnchor | null> {
      assertPermission(ctx, 'audit.verify')
      const { db, tenantId } = await dbOf(ctx)
      return anchorInternal(db, tenantId, upToSeq)
    },

    async partitions(ctx: Ctx): Promise<AuditPartition[]> {
      assertPermission(ctx, 'audit.read')
      const { db, tenantId } = await dbOf(ctx)
      const rows = await scopedTable(db, tenantId, 'audit_partition')
        .select()
        .orderBy('month', 'asc')
        .execute()
      return rows.map((row) => ({
        tenantId: row.tenant_id,
        month: row.month,
        eventCount: toBigIntValue(row.event_count),
        createdAt: toNullableIso(row.created_at) ?? '',
      }))
    },
  }
  return service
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
    emits: [],
    listensTo: [],
    permissions: ['audit.read', 'audit.verify', 'audit.export'],
  })
}
