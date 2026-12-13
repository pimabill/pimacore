import {
  type AuditAppendInput,
  type AuditSink,
  type Ctx,
  defineCommand,
  defineQuery,
  type ModuleRuntime,
  newId,
  type PublicOperations,
  s,
} from '@pimacore/core'
import { toBigIntValue } from '@pimacore/storage'
import { anchorsInRange, verifyTrail } from './domain'
import {
  AUDIT_SEQUENCE,
  type AuditEventRow,
  AuditStore,
  rowToEvent,
  rowToPartition,
  type SeqRange,
} from './store'
import {
  type AuditAnchor,
  type AuditEvent,
  type AuditPartition,
  type FieldChange,
  hashEvent,
  normaliseForAudit,
  type VerifyResult,
} from './types'

/**
 * The sink the kernel writes every audit entry through, inside the
 * command's savepoint. It is the audit itself, so it is not a command.
 */
export interface AuditWriter extends AuditSink {
  append(ctx: Ctx, input: AuditAppendInput): Promise<AuditEvent>
}

export function createAuditSink(runtime: ModuleRuntime): AuditWriter {
  return {
    async append(ctx: Ctx, input: AuditAppendInput): Promise<AuditEvent> {
      const store = await AuditStore.open(runtime, ctx)
      const { mode, redact, anchorEvery } = runtime.config.audit
      const seq = Number(await runtime.sequences.next(ctx, AUDIT_SEQUENCE))
      const prevHash = mode === 'chained' ? ((await store.latestEvent())?.hash ?? null) : null

      const normalised = normaliseForAudit(input.changes) as Record<string, FieldChange>
      const changes =
        redact === undefined
          ? normalised
          : (normaliseForAudit(redact(normalised)) as Record<string, FieldChange>)

      const now = runtime.clock.now()
      const at = now.toISOString()
      const id = newId(now.getTime())
      const hash = hashEvent({
        tenantId: store.tenantId,
        seq,
        id,
        actorId: ctx.actor.id,
        actorType: ctx.actor.type,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId,
        changes,
        requestId: ctx.requestId ?? null,
        at,
        prevHash,
      })
      const row: AuditEventRow = {
        tenant_id: store.tenantId,
        seq: BigInt(seq),
        id,
        actor_id: ctx.actor.id,
        actor_type: ctx.actor.type,
        action: input.action,
        entity_type: input.entityType,
        entity_id: input.entityId,
        changes: JSON.stringify(changes),
        request_id: ctx.requestId ?? null,
        at,
        hash,
        prev_hash: prevHash,
      }
      await store.insertEvent(row)
      await store.touchPartition(at)
      if (mode === 'anchored' && seq - (await store.lastAnchoredSeq()) >= anchorEvery) {
        await store.anchor(seq)
      }
      return rowToEvent(row)
    },
  }
}

const range = s
  .object({ from: s.integer({ min: 1 }), to: s.integer({ min: 1 }) })
  .describe('Inclusive sequence range.')

const fieldChange = s.object({ from: s.json(), to: s.json() })

export const recordEvent = defineCommand({
  name: 'audit.event.record',
  permission: 'audit.write',
  description:
    "Record an audit event for one of the host application's own entities, on the same hashed trail.",
  input: s.object({
    action: s.string({ min: 1, max: 191, pattern: /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/ }),
    entityType: s.string({ min: 1, max: 191 }),
    entityId: s.string({ min: 1, max: 191 }),
    changes: s.record(fieldChange),
  }),
  selfAudited: 'writes the audit event itself, through the same sink the kernel uses',
  async handler(cx, input): Promise<AuditEvent> {
    return createAuditSink(cx.runtime).append(cx.ctx, {
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      changes: input.changes as Record<string, FieldChange>,
    })
  },
})

export const anchorTrail = defineCommand({
  name: 'audit.anchor',
  permission: 'audit.verify',
  description:
    'Store the Merkle root of every event since the last anchor, so later tampering is detectable.',
  input: s.object({ upToSeq: s.integer({ min: 1 }).optional() }),
  selfAudited: 'writes only an anchor row, which audit.verify checks against the events',
  async handler(cx, input): Promise<AuditAnchor | null> {
    const store = await AuditStore.open(cx.runtime, cx.ctx)
    return store.anchor(input.upToSeq)
  },
})

export const verifyAudit = defineQuery({
  name: 'audit.verify',
  permission: 'audit.verify',
  description:
    'Check the trail for gaps, altered events, broken chain links and anchor mismatches.',
  input: s.object({ range: range.optional() }),
  async handler(cx, input): Promise<VerifyResult> {
    const store = await AuditStore.open(cx.runtime, cx.ctx)
    const mode = cx.runtime.config.audit.mode
    const lastIssued = Number(await cx.runtime.sequences.current(cx.ctx, AUDIT_SEQUENCE))
    const from = input.range?.from ?? 1
    const to = Math.min(input.range?.to ?? lastIssued, lastIssued)
    const rows = await store.events(input.range)
    const anchors = mode === 'anchored' ? await store.anchors() : []
    const anchored = new Map<number, AuditEventRow[]>()
    for (const anchor of anchorsInRange(anchors, from, to)) {
      const anchorRange: SeqRange = {
        from: Number(toBigIntValue(anchor.from_seq)),
        to: Number(toBigIntValue(anchor.to_seq)),
      }
      anchored.set(anchorRange.from, await store.events(anchorRange))
    }
    return verifyTrail({
      tenantId: store.tenantId,
      mode,
      rows,
      previous: mode === 'chained' && from > 1 ? await store.event(from - 1) : undefined,
      lastIssued,
      anchors,
      anchored,
      range: input.range,
    })
  },
})

export const entityTimeline = defineQuery({
  name: 'audit.timeline',
  permission: 'audit.read',
  description: "One entity's audit events, oldest first.",
  input: s.object({ entityType: s.string({ min: 1 }), entityId: s.string({ min: 1 }) }),
  async handler(cx, input): Promise<AuditEvent[]> {
    const store = await AuditStore.open(cx.runtime, cx.ctx)
    return (await store.timeline(input.entityType, input.entityId)).map(rowToEvent)
  },
})

export const exportEvents = defineQuery({
  name: 'audit.export',
  permission: 'audit.export',
  description: "The tenant's audit events in sequence order, optionally limited to a range.",
  input: s.object({ range: range.optional() }),
  async handler(cx, input): Promise<AuditEvent[]> {
    const store = await AuditStore.open(cx.runtime, cx.ctx)
    return (await store.events(input.range)).map(rowToEvent)
  },
})

export const listPartitions = defineQuery({
  name: 'audit.partitions',
  permission: 'audit.read',
  description: 'Event counts per month, for retention and archiving.',
  input: s.object({}),
  async handler(cx): Promise<AuditPartition[]> {
    const store = await AuditStore.open(cx.runtime, cx.ctx)
    return (await store.partitions()).map(rowToPartition)
  },
})

export const auditCommands = [recordEvent, anchorTrail] as const
export const auditQueries = [verifyAudit, entityTimeline, exportEvents, listPartitions] as const

/** The audit module's public operations by name, with their input and result types, for typed clients. */
export type AuditOperations = PublicOperations<
  (typeof auditCommands)[number] | (typeof auditQueries)[number]
>
