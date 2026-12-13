import { toBigIntValue, toNullableIso, toNullableString } from '@pimacore/storage'
import type { AuditAnchorRow, AuditEventRow, SeqRange } from './store'
import {
  type AuditActorType,
  type FieldChange,
  hashEvent,
  merkleRoot,
  type VerifyResult,
} from './types'

/** What `verifyTrail` checks one tenant's trail against. Pure: no I/O. */
export interface TrailEvidence {
  readonly tenantId: string
  readonly mode: 'chained' | 'anchored'
  /** The events in the range, ordered by seq. */
  readonly rows: readonly AuditEventRow[]
  /** The event just before the range, when the range does not start at 1. */
  readonly previous: AuditEventRow | undefined
  /** The last sequence number issued, recorded independently of the rows. */
  readonly lastIssued: number
  /** Every anchor, ordered by `from_seq` (anchored mode). */
  readonly anchors: readonly AuditAnchorRow[]
  /** Events covered by each anchor in range, keyed by its `from_seq`. */
  readonly anchored: ReadonlyMap<number, readonly AuditEventRow[]>
  readonly range: SeqRange | undefined
}

const seqOf = (row: AuditEventRow): number => Number(toBigIntValue(row.seq))

/** Recompute an event's hash from its stored fields. */
export function recomputeHash(tenantId: string, row: AuditEventRow): string {
  return hashEvent({
    tenantId,
    seq: seqOf(row),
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
}

/** The anchors that overlap a sequence range. */
export function anchorsInRange(
  anchors: readonly AuditAnchorRow[],
  from: number,
  to: number,
): AuditAnchorRow[] {
  return anchors.filter(
    (anchor) =>
      Number(toBigIntValue(anchor.to_seq)) >= from && Number(toBigIntValue(anchor.from_seq)) <= to,
  )
}

/**
 * Check a trail: no sequence gaps (the last issued number is known
 * independently, so deleting the newest events is a gap, not a shorter
 * trail), every hash recomputes, chain links hold in chained mode, and in
 * anchored mode anchors tile the trail from seq 1 with matching roots.
 */
export function verifyTrail(evidence: TrailEvidence): VerifyResult {
  const { rows, mode, lastIssued, range } = evidence
  const from = range?.from ?? 1
  const to = Math.min(range?.to ?? lastIssued, lastIssued)

  let expectedPrev: string | null = null
  if (mode === 'chained' && from > 1) {
    if (evidence.previous === undefined) {
      return { valid: false, brokenAt: from, reason: `missing seq ${from - 1} before range start` }
    }
    expectedPrev = evidence.previous.hash
  }

  for (const [index, row] of rows.entries()) {
    const seq = seqOf(row)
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
    if (recomputeHash(evidence.tenantId, row) !== row.hash) {
      return { valid: false, brokenAt: seq, reason: 'event hash mismatch (row altered)' }
    }
    expectedPrev = row.hash
  }

  const expectedCount = Math.max(to - from + 1, 0)
  if (rows.length > expectedCount) {
    return {
      valid: false,
      brokenAt: to + 1,
      reason: `event seq ${to + 1} exists beyond the last issued seq ${lastIssued} (sequence altered)`,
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
    let nextFrom = 1
    for (const anchor of evidence.anchors) {
      const anchorFrom = Number(toBigIntValue(anchor.from_seq))
      if (anchorFrom !== nextFrom) {
        return {
          valid: false,
          brokenAt: nextFrom,
          reason: `anchor gap: expected an anchor starting at seq ${nextFrom}, found ${anchorFrom}`,
        }
      }
      nextFrom = Number(toBigIntValue(anchor.to_seq)) + 1
    }
    for (const anchor of anchorsInRange(evidence.anchors, from, to)) {
      const anchorFrom = Number(toBigIntValue(anchor.from_seq))
      const anchorTo = Number(toBigIntValue(anchor.to_seq))
      const covered = evidence.anchored.get(anchorFrom) ?? []
      const expected = anchorTo - anchorFrom + 1
      if (covered.length !== expected) {
        return {
          valid: false,
          brokenAt: anchorFrom + covered.length,
          reason: `anchor ${anchorFrom}-${anchorTo} covers ${covered.length} events, expected ${expected}`,
        }
      }
      if (merkleRoot(covered.map((row) => row.hash)) !== anchor.root_hash) {
        return { valid: false, brokenAt: anchorTo, reason: 'anchor root mismatch' }
      }
    }
  }
  return { valid: true }
}
