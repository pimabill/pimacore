import type { SqlExecutor } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { createKysely } from '../src/kysely-dialect'

interface ProbeRow {
  id: string
  at: string
  amount: bigint
  flag: boolean
}

interface ProbeDatabase {
  probe: ProbeRow
}

function recordingExecutor(captured: { params: readonly unknown[] }): SqlExecutor {
  return {
    dialect: 'mysql',
    async query<T>() {
      return [] as T[]
    },
    async execute(_sql: string, params: readonly unknown[] = []) {
      captured.params = params
      return { affected: 1 }
    },
  }
}

describe('ExecutorDriver parameter conversion', () => {
  it('rewrites ISO timestamps to MySQL DATETIME literals at the boundary', async () => {
    const captured: { params: readonly unknown[] } = { params: [] }
    const db = createKysely<ProbeDatabase>(recordingExecutor(captured), 'mysql')
    await db
      .insertInto('probe')
      .values({
        id: 'x',
        at: '2026-12-12T15:43:29.887Z',
        amount: 42n,
        flag: true,
      })
      .execute()
    // id, at (T/Z → space, no Z), amount (bigint → string), flag (bool → 1)
    expect(captured.params).toEqual(['x', '2026-12-12 15:43:29.887', '42', 1])
  })

  it('leaves ISO timestamps untouched on postgres', async () => {
    const captured: { params: readonly unknown[] } = { params: [] }
    const executor: SqlExecutor = {
      dialect: 'postgres',
      async query<T>() {
        return [] as T[]
      },
      async execute(_sql: string, params: readonly unknown[] = []) {
        captured.params = params
        return { affected: 1 }
      },
    }
    const db = createKysely<ProbeDatabase>(executor, 'postgres')
    await db
      .insertInto('probe')
      .values({
        id: 'x',
        at: '2026-12-12T15:43:29.887Z',
        amount: 42n,
        flag: true,
      })
      .execute()
    expect(captured.params).toEqual(['x', '2026-12-12T15:43:29.887Z', '42', true])
  })
})
