import type { SqlExecutor } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { nodeSqliteExecutor } from '../src/executors'
import { rollbackMigrations, runMigrations } from '../src/migrations'

async function memoryExecutor(): Promise<SqlExecutor> {
  const { DatabaseSync } = await import('node:sqlite')
  return nodeSqliteExecutor(new DatabaseSync(':memory:'))
}

const stepOne = { id: 'one', up: 'CREATE TABLE t_one (id TEXT PRIMARY KEY)' }
const stepTwo = { id: 'two', up: 'CREATE TABLE t_two (id TEXT PRIMARY KEY)' }
const steps = [stepOne, stepTwo]

describe('migration runner (sqlite)', () => {
  it('applies, skips on re-run, and rolls back', async () => {
    const executor = await memoryExecutor()

    const first = await runMigrations(executor, 'sqlite', steps)
    expect(first.applied).toEqual(['one', 'two'])

    const second = await runMigrations(executor, 'sqlite', steps)
    expect(second.applied).toEqual([])
    expect(second.skipped).toEqual(['one', 'two'])

    const withDowns = steps.map((step) => ({
      ...step,
      down: `DROP TABLE ${step.id === 'one' ? 't_one' : 't_two'}`,
    }))
    const rolled = await rollbackMigrations(executor, 'sqlite', withDowns)
    expect(rolled.applied).toEqual(['two', 'one'])

    const again = await runMigrations(executor, 'sqlite', steps)
    expect(again.applied).toEqual(['one', 'two'])
  })

  it('detects checksum edits to applied migrations', async () => {
    const executor = await memoryExecutor()
    await runMigrations(executor, 'sqlite', steps)
    await expect(
      runMigrations(executor, 'sqlite', [
        { id: 'one', up: 'CREATE TABLE t_one (id TEXT PRIMARY KEY, extra TEXT)' },
      ]),
    ).rejects.toThrowError(expect.objectContaining({ code: 'MIGRATION_CHECKSUM_MISMATCH' }))
  })

  it('resumes after a failing step', async () => {
    const executor = await memoryExecutor()
    const broken = [stepOne, { id: 'bad', up: 'CREATE TABLE nope (' }, stepTwo]
    await expect(runMigrations(executor, 'sqlite', broken)).rejects.toThrowError(
      expect.objectContaining({ code: 'MIGRATION_FAILED' }),
    )
    const fixed = [stepOne, { id: 'bad', up: 'CREATE TABLE t_bad (id TEXT PRIMARY KEY)' }, stepTwo]
    const report = await runMigrations(executor, 'sqlite', fixed)
    expect(report.applied).toEqual(['bad', 'two'])
    expect(report.skipped).toEqual(['one'])
  })

  it('refuses rollback of an irreversible step', async () => {
    const executor = await memoryExecutor()
    await runMigrations(executor, 'sqlite', steps)
    await expect(rollbackMigrations(executor, 'sqlite', steps)).rejects.toThrowError(
      expect.objectContaining({ code: 'MIGRATION_FAILED' }),
    )
  })

  it('fails capability-gated steps the engine cannot satisfy', async () => {
    const executor = await memoryExecutor()
    await expect(
      runMigrations(executor, 'sqlite', [
        { id: 'rls-step', up: 'CREATE TABLE t_rls (id TEXT)', requires: ['rls'] },
      ]),
    ).rejects.toThrowError(expect.objectContaining({ code: 'MIGRATION_FAILED' }))
  })
})
