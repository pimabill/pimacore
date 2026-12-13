import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  compareMigrationLock,
  computeMigrationLock,
  type LockedStep,
  type MigrationLock,
} from './migration-lock-lib'

const lockPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations.lock.json',
)

describe('migrations.lock.json', () => {
  it('matches the code: no published step changed, and no step is unrecorded', () => {
    const locked = JSON.parse(readFileSync(lockPath, 'utf8')) as MigrationLock
    const { violations, pending } = compareMigrationLock(locked, computeMigrationLock())
    expect(violations, 'Express schema changes as new steps').toEqual([])
    expect(pending, 'Run pnpm migrations:lock and commit the lock').toEqual([])
  })
})

describe('compareMigrationLock', () => {
  const step = (id: string, sum = 'a'): LockedStep => ({
    id,
    checksums: {
      'postgres.full': sum,
      'postgres.guardless': sum,
      'mysql.full': sum,
      'mysql.guardless': sum,
      'sqlite.full': sum,
      'sqlite.guardless': sum,
    },
  })
  const lock = (modules: Record<string, LockedStep[]>): MigrationLock => ({
    lockfileVersion: 1,
    modules,
  })

  it('accepts appended steps and modules as pending', () => {
    const result = compareMigrationLock(
      lock({ m: [step('m.one')] }),
      lock({ m: [step('m.one'), step('m.two')], n: [step('n.one')] }),
    )
    expect(result.violations).toEqual([])
    expect(result.pending).toEqual(['m: new step m.two', 'n: new module with 1 steps'])
  })

  it('reports edited, removed, reordered steps and removed modules', () => {
    const result = compareMigrationLock(
      lock({ m: [step('m.one'), step('m.two'), step('m.three')], gone: [step('gone.one')] }),
      lock({ m: [step('m.one', 'b'), step('m.three')] }),
    )
    expect(result.violations).toHaveLength(6 + 2 + 1)
    expect(result.violations).toContain('m: step m.one changed on mysql.full')
    expect(result.violations).toContain(
      'm: step 2 is m.three, the lock has m.two (renamed or reordered)',
    )
    expect(result.violations).toContain('m: step m.three removed')
    expect(result.violations).toContain('gone: module and its migrations removed')
  })
})
