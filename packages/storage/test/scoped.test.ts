import type { SqlExecutor } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { createKysely } from '../src/kysely-dialect'
import { scopedTable } from '../src/scoped'

interface AccountRow {
  tenant_id: string
  id: string
  code: string
  name: string
}

interface Db {
  ledger_account: AccountRow
}

function recordingExecutor(dialect: SqlExecutor['dialect'] = 'postgres') {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  const executor: SqlExecutor = {
    ...(dialect === undefined ? {} : { dialect }),
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      calls.push({ sql, params })
      return [{ id: 'row_1' }] as T[]
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      calls.push({ sql, params })
      return { affected: 1 }
    },
  }
  return { executor, calls }
}

describe('scopedTable', () => {
  it('stamps tenant_id on insert and refuses a foreign tenant row', async () => {
    const { executor, calls } = recordingExecutor()
    const db = createKysely<Db>(executor, 'postgres')
    const accounts = scopedTable(db, 't_acme', 'ledger_account')

    await accounts.insert({ id: 'a1', code: '1100', name: 'Bank' })
    expect(calls[0]?.sql).toContain('"tenant_id"')
    expect(calls[0]?.params).toEqual(['a1', '1100', 'Bank', 't_acme'])

    await expect(
      accounts.insert({ tenant_id: 't_other', id: 'a2', code: '1200', name: 'x' }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(calls).toHaveLength(1)
  })

  it('always predicates tenant_id on select, update and delete', async () => {
    const { executor, calls } = recordingExecutor()
    const db = createKysely<Db>(executor, 'postgres')
    const accounts = scopedTable(db, 't_acme', 'ledger_account')

    await accounts.select().where('code', '=', '1100').execute()
    await accounts.update().set({ name: 'Bank' }).where('id', '=', 'a1').execute()
    await accounts.deleteFrom().where('id', '=', 'a1').execute()

    for (const call of calls) expect(call.sql).toContain('"tenant_id" = $')
    expect(calls[0]?.params).toEqual(['t_acme', '1100'])
  })

  it('refuses to build queries for a scope without a tenant', () => {
    const { executor } = recordingExecutor()
    const db = createKysely<Db>(executor, 'postgres')
    expect(() => scopedTable(db, '', 'ledger_account')).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('compiles column names at build time (a typo is a type error, not a runtime one)', async () => {
    const { executor, calls } = recordingExecutor('sqlite')
    const db = createKysely<Db>(executor, 'sqlite')
    const accounts = scopedTable(db, 't1', 'ledger_account')
    await accounts.select().where('code', '=', '1100').execute()
    await accounts
      .select()
      // @ts-expect-error deliberate: 'nope' is not a column of ledger_account
      .where('nope', '=', 'x')
      .execute()
      .catch(() => undefined)
    expect(calls.length).toBeGreaterThan(0)
  })
})
