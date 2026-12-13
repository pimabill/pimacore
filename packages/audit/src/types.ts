import { createHash } from 'node:crypto'

export type AuditActorType = 'user' | 'system' | 'api_key'

export interface FieldChange {
  readonly from: unknown
  readonly to: unknown
}

/**
 * One append-only fact. `changes` holds only the fields that actually changed,
 * which keeps the trail cheap enough to be mandatory.
 */
export interface AuditEvent {
  readonly id: string
  readonly tenantId: string
  readonly seq: number
  readonly actorId: string
  readonly actorType: AuditActorType
  readonly action: string
  readonly entityType: string
  readonly entityId: string
  readonly changes: Readonly<Record<string, FieldChange>>
  readonly requestId: string | null
  readonly at: string
  readonly hash: string
  /** Previous event's hash in `chained` mode; null in anchored mode and at genesis. */
  readonly prevHash: string | null
}

export interface AuditAppendInput {
  readonly tenantId: string
  readonly seq: number
  readonly id: string
  readonly actorId: string
  readonly actorType: AuditActorType
  readonly action: string
  readonly entityType: string
  readonly entityId: string
  readonly changes: Readonly<Record<string, FieldChange>>
  readonly requestId?: string | null
  readonly at: string
  readonly prevHash?: string | null
}

/** Deterministic JSON: sorted keys, so the same event always hashes the same. */
export function stableStringify(value: unknown): string {
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`
}

/** Per-row hash. Anchoring (Merkle root) is layered on top, without locks. */
export function hashEvent(input: AuditAppendInput): string {
  const canonical = stableStringify({
    tenantId: input.tenantId,
    seq: input.seq,
    id: input.id,
    actorId: input.actorId,
    actorType: input.actorType,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    changes: input.changes,
    requestId: input.requestId ?? null,
    at: input.at,
    prevHash: input.prevHash ?? null,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Reduce a value to its stored JSON shape: bigint → decimal string, Date →
 * ISO string, values with `toJSON` (Money) → their wire form, `undefined`
 * object members dropped. Applied before hashing, so the hash always
 * covers exactly what is stored.
 */
export function normaliseForAudit(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(normaliseForAudit)
  const toJSON = (value as { toJSON?: unknown }).toJSON
  if (typeof toJSON === 'function') {
    return normaliseForAudit((toJSON as () => unknown).call(value))
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry !== undefined) out[key] = normaliseForAudit(entry)
  }
  return out
}

/**
 * Build an audit change set from two record-shaped snapshots: only fields
 * whose normalised form differs appear, missing fields read as null.
 */
export function diffChanges(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): Record<string, FieldChange> {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changes: Record<string, FieldChange> = {}
  for (const key of [...keys].sort()) {
    const from = normaliseForAudit(before[key] ?? null)
    const to = normaliseForAudit(after[key] ?? null)
    if (stableStringify(from) !== stableStringify(to)) {
      changes[key] = { from, to }
    }
  }
  return changes
}

/** Combine two leaf hashes into their parent. Leaves are raw digest bytes. */
export function combineHashes(leftHex: string, rightHex: string): string {
  return createHash('sha256')
    .update(Buffer.concat([Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex')]))
    .digest('hex')
}

/**
 * Merkle root over event hashes in sequence order. An odd node is promoted
 * to the next level unchanged. The empty range roots at sha256('').
 */
export function merkleRoot(hashes: readonly string[]): string {
  if (hashes.length === 0) return createHash('sha256').update('', 'utf8').digest('hex')
  let level = [...hashes]
  while (level.length > 1) {
    const next: string[] = []
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] ?? ''
      const right = level[i + 1]
      next.push(right === undefined ? left : combineHashes(left, right))
    }
    level = next
  }
  return level[0] ?? ''
}

export interface AuditAnchor {
  readonly tenantId: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly rootHash: string
  readonly createdAt: string
  readonly sinkRef: string | null
}

export interface AuditPartition {
  readonly tenantId: string
  readonly month: string
  readonly eventCount: bigint
  readonly createdAt: string
}

export interface VerifyResult {
  readonly valid: boolean
  /** Sequence at which verification first failed (missing, altered, or anchor start). */
  readonly brokenAt?: number
  readonly reason?: string
}

export interface AuditQuery {
  verify(tenantId: string, range?: { from: number; to: number }): Promise<VerifyResult>
  timeline(tenantId: string, entityType: string, entityId: string): Promise<AuditEvent[]>
}
