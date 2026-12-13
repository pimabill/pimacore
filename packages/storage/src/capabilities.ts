import type { CapabilityName, DialectKind } from '@pimacore/core'

export type Engine = 'postgres' | 'mysql' | 'mariadb' | 'sqlite'

/**
 * What an engine can actually do. The kernel selects a strategy from this
 * declaration, never from the engine's name, so a missing capability is a
 * supported configuration rather than a crash.
 */
export interface DialectCapabilities extends Record<CapabilityName, boolean> {
  readonly engine: Engine
  /** Human-readable note shown by `erp.describe()` and in error messages. */
  readonly notes?: readonly string[]
}

export const postgres: DialectCapabilities = {
  engine: 'postgres',
  sharedLock: true,
  exclusiveLock: true,
  insertIgnore: true,
  returning: true,
  ddlInTransaction: true,
  triggers: true,
  deferrableConstraints: true,
  skipLocked: true,
  rls: true,
  singleWriter: false,
}

export const mysql: DialectCapabilities = {
  engine: 'mysql',
  sharedLock: true,
  exclusiveLock: true,
  insertIgnore: true,
  returning: false,
  ddlInTransaction: false,
  triggers: true,
  deferrableConstraints: false,
  skipLocked: true,
  rls: false,
  singleWriter: false,
  notes: ['DDL auto-commits: every migration step must be resumable.'],
}

export const mariadb: DialectCapabilities = {
  ...mysql,
  engine: 'mariadb',
  returning: true,
  notes: ['Runs on the MySQL adapter. Community-supported, no tier claim.'],
}

export const sqlite: DialectCapabilities = {
  engine: 'sqlite',
  sharedLock: false,
  exclusiveLock: false,
  insertIgnore: true,
  returning: true,
  ddlInTransaction: true,
  triggers: true,
  deferrableConstraints: false,
  skipLocked: false,
  rls: false,
  singleWriter: true,
  notes: ['Single writer: serialised transactions, no row locks.'],
}

export const dialects = { postgres, mysql, mariadb, sqlite } as const

export function capabilitiesFor(engine: Engine): DialectCapabilities {
  return dialects[engine]
}

/** Map an engine to the SQL dialect family it speaks (MariaDB speaks MySQL). */
export function dialectKindOf(engine: Engine): DialectKind {
  switch (engine) {
    case 'postgres':
      return 'postgres'
    case 'mysql':
    case 'mariadb':
      return 'mysql'
    case 'sqlite':
      return 'sqlite'
  }
}

export function engineForKind(kind: DialectKind): Engine {
  switch (kind) {
    case 'postgres':
      return 'postgres'
    case 'mysql':
      return 'mysql'
    case 'sqlite':
      return 'sqlite'
  }
}
