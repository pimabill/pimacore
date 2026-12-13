import { invalidInput } from './errors'
import type { AuditChangeInput } from './ports'

export type AuditMode = 'anchored' | 'chained'

/**
 * `full` installs every guard the dialect declares; `guardless` installs no
 * triggers, RLS or foreign keys. Both profiles must behave identically —
 * guardless exists to prove the service layer is sufficient.
 */
export type ErpProfile = 'full' | 'guardless'

export interface AuditConfigInput {
  /** `anchored` (default) is parallel-safe Merkle anchoring; `chained` is the per-tenant prev-hash chain. */
  readonly mode?: AuditMode
  /** Auto-anchor after this many events per tenant. Defaults to 1000. */
  readonly anchorEvery?: number
  /** Host hook that strips or masks change payloads before they are written. Runs before hashing. */
  readonly redact?: (
    changes: Readonly<Record<string, AuditChangeInput>>,
  ) => Readonly<Record<string, AuditChangeInput>>
}

export interface ErpConfigInput {
  readonly audit?: AuditConfigInput
  readonly profile?: ErpProfile
  /** Series whose document numbers must be gapless. */
  readonly gaplessSeries?: readonly string[]
}

export interface ResolvedAuditConfig {
  readonly mode: AuditMode
  readonly anchorEvery: number
  readonly redact?: (
    changes: Readonly<Record<string, AuditChangeInput>>,
  ) => Readonly<Record<string, AuditChangeInput>>
}

export interface ResolvedErpConfig {
  readonly audit: ResolvedAuditConfig
  readonly profile: ErpProfile
  readonly gaplessSeries: readonly string[]
}

const DEFAULT_ANCHOR_EVERY = 1000

/** Resolve user config against defaults, validating every field. Throws with a fix. */
export function defineConfig(input: ErpConfigInput = {}): ResolvedErpConfig {
  const auditInput = input.audit ?? {}

  const mode = auditInput.mode ?? 'anchored'
  if (mode !== 'anchored' && mode !== 'chained') {
    throw invalidInput(`Audit mode must be 'anchored' or 'chained', received ${String(mode)}.`)
  }

  const anchorEvery = auditInput.anchorEvery ?? DEFAULT_ANCHOR_EVERY
  if (!Number.isInteger(anchorEvery) || anchorEvery <= 0) {
    throw invalidInput(`audit.anchorEvery must be a positive integer, received ${anchorEvery}.`)
  }

  const profile = input.profile ?? 'full'
  if (profile !== 'full' && profile !== 'guardless') {
    throw invalidInput(`Profile must be 'full' or 'guardless', received ${String(profile)}.`)
  }

  const gaplessSeries = input.gaplessSeries ?? []
  for (const series of gaplessSeries) {
    if (typeof series !== 'string' || series.length === 0) {
      throw invalidInput('gaplessSeries entries must be non-empty strings.')
    }
  }

  return {
    audit: {
      mode,
      anchorEvery,
      ...(auditInput.redact === undefined ? {} : { redact: auditInput.redact }),
    },
    profile,
    gaplessSeries: [...gaplessSeries],
  }
}
