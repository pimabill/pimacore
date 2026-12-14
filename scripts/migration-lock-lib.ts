import type { DialectKind, MigrationStep, ModuleManifest } from '@pimacore/core'
import { kernelMigrations, stepChecksum } from '@pimacore/storage'
import {
  approvals,
  audit,
  catalog,
  documents,
  fields,
  inventory,
  ledger,
  parties,
  payments,
  settings,
} from '../packages/pimacore/src/index'

/**
 * The migration lock: every published migration step of the
 * kernel and of each first-party module, with the checksum of the SQL it
 * runs on every dialect and profile. Entries are append-only: an existing
 * step may never change or disappear, because databases in the field have
 * already applied it. Locked per module, so adding a module or a step to
 * one module never disturbs another's history.
 */

export const LOCKFILE_VERSION = 1

export const TARGETS = [
  'postgres.full',
  'postgres.guardless',
  'mysql.full',
  'mysql.guardless',
  'sqlite.full',
  'sqlite.guardless',
] as const

export type Target = (typeof TARGETS)[number]

export interface LockedStep {
  readonly id: string
  readonly checksums: Readonly<Record<Target, string>>
}

export interface MigrationLock {
  readonly lockfileVersion: number
  readonly modules: Readonly<Record<string, readonly LockedStep[]>>
}

/** Every first-party module, as the umbrella would install them. */
export function firstPartyModules(): readonly ModuleManifest[] {
  return [
    audit(),
    fields(),
    settings(),
    ledger(),
    parties(),
    catalog(),
    approvals(),
    documents(),
    payments(),
    inventory(),
  ]
}

function lockStep(step: MigrationStep): LockedStep {
  const checksums = Object.fromEntries(
    TARGETS.map((target) => {
      const [kind, profile] = target.split('.') as [DialectKind, 'full' | 'guardless']
      return [target, stepChecksum(step, kind, { guards: profile === 'full' })]
    }),
  ) as Record<Target, string>
  return { id: step.id, checksums }
}

/** The lock as the code defines it right now. */
export function computeMigrationLock(
  modules: readonly ModuleManifest[] = firstPartyModules(),
): MigrationLock {
  const entries: [string, readonly LockedStep[]][] = [['kernel', kernelMigrations().map(lockStep)]]
  for (const module of [...modules].sort((a, b) => a.id.localeCompare(b.id))) {
    entries.push([module.id, (module.migrations ?? []).map(lockStep)])
  }
  return { lockfileVersion: LOCKFILE_VERSION, modules: Object.fromEntries(entries) }
}

export interface LockComparison {
  /** Published history that changed or vanished: never acceptable. */
  readonly violations: readonly string[]
  /** Steps or modules the code has and the lock does not yet record. */
  readonly pending: readonly string[]
}

export function compareMigrationLock(
  locked: MigrationLock,
  current: MigrationLock,
): LockComparison {
  const violations: string[] = []
  const pending: string[] = []
  if (locked.lockfileVersion !== current.lockfileVersion) {
    violations.push(
      `lockfileVersion is ${locked.lockfileVersion}, this tool writes ${current.lockfileVersion}`,
    )
  }
  for (const [moduleId, lockedSteps] of Object.entries(locked.modules)) {
    const currentSteps = current.modules[moduleId]
    if (currentSteps === undefined) {
      if (lockedSteps.length > 0) violations.push(`${moduleId}: module and its migrations removed`)
      continue
    }
    lockedSteps.forEach((lockedStep, index) => {
      const currentStep = currentSteps[index]
      if (currentStep === undefined) {
        violations.push(`${moduleId}: step ${lockedStep.id} removed`)
      } else if (currentStep.id !== lockedStep.id) {
        violations.push(
          `${moduleId}: step ${index + 1} is ${currentStep.id}, the lock has ${lockedStep.id} (renamed or reordered)`,
        )
      } else {
        for (const target of TARGETS) {
          if (currentStep.checksums[target] !== lockedStep.checksums[target]) {
            violations.push(`${moduleId}: step ${lockedStep.id} changed on ${target}`)
          }
        }
      }
    })
    for (const added of currentSteps.slice(lockedSteps.length)) {
      pending.push(`${moduleId}: new step ${added.id}`)
    }
  }
  for (const [moduleId, steps] of Object.entries(current.modules)) {
    if (!(moduleId in locked.modules) && steps.length > 0) {
      pending.push(`${moduleId}: new module with ${steps.length} steps`)
    }
  }
  return { violations, pending }
}
