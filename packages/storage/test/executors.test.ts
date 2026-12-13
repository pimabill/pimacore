import type { SqlExecutor } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { mysqlExecutor, pgExecutor, sqliteExecutor } from '../src/executors'

describe('pgExecutor', () => {
  it('maps rows and affected count', async () => {
    const calls: { text: string; values: readonly unknown[] | undefined }[] = []
    const client = {
      async query(text: string, values?: readonly unknown[]) {
        calls.push({ text, values })
        return { rows: [{ id: 'a' }], rowCount: 1 }
      },
    }
    const executor = pgExecutor(client)
    await expect(executor.query('select 1', [])).resolves.toEqual([{ id: 'a' }])
    await expect(executor.execute('update t', [])).resolves.toEqual({ affected: 1 })
    expect(calls).toHaveLength(2)
  })
})

describe('mysqlExecutor', () => {
  it('maps rows and affectedRows', async () => {
    const connection = {
      async execute(sql: string): Promise<[unknown, unknown]> {
        if (sql.startsWith('select')) return [[{ id: 1 }], []]
        return [{ affectedRows: 3 }, []]
      },
      async query(): Promise<[unknown, unknown]> {
        throw new Error('prepared statements only')
      },
    }
    const executor = mysqlExecutor(connection)
    await expect(executor.query('select 1')).resolves.toEqual([{ id: 1 }])
    await expect(executor.execute('update t')).resolves.toEqual({ affected: 3 })
  })

  it('refuses a non-row result from a query', async () => {
    const connection = {
      async execute(): Promise<[unknown, unknown]> {
        return [{ affectedRows: 0 }, []]
      },
      async query(): Promise<[unknown, unknown]> {
        return [{ affectedRows: 0 }, []]
      },
    }
    await expect(mysqlExecutor(connection).query('select 1')).rejects.toThrow()
  })

  it('sends transaction control over the text protocol, which MySQL requires', async () => {
    const prepared: string[] = []
    const text: string[] = []
    const executor = mysqlExecutor({
      async execute(sql: string): Promise<[unknown, unknown]> {
        prepared.push(sql)
        return [{ affectedRows: 0 }, []]
      },
      async query(sql: string): Promise<[unknown, unknown]> {
        text.push(sql)
        return [{ affectedRows: 0 }, []]
      },
    })
    for (const statement of [
      'start transaction',
      'savepoint pc_1',
      'release savepoint pc_1',
      'rollback to savepoint pc_1',
      'commit',
    ]) {
      await executor.execute(statement)
    }
    await executor.execute('update t set a = ?', [1])
    expect(text).toHaveLength(5)
    expect(prepared).toEqual(['update t set a = ?'])
  })
})

describe('sqliteExecutor', () => {
  it('maps all() and run().changes', async () => {
    const database = {
      prepare(sql: string) {
        return {
          all: () => (sql.startsWith('select') ? [{ id: 1 }] : []),
          run: () => ({ changes: 2 }),
        }
      },
    }
    const executor = sqliteExecutor(database)
    await expect(executor.query('select 1')).resolves.toEqual([{ id: 1 }])
    await expect(executor.execute('update t')).resolves.toEqual({ affected: 2 })
  })
})

describe('ExecutorDriver', () => {
  const executor: SqlExecutor = {
    async query<T>() {
      return [{ ok: true }] as T[]
    },
    async execute() {
      return { affected: 1 }
    },
  }

  it('routes a read through query', async () => {
    const { ExecutorDriver } = await import('../src/kysely-driver')
    const driver = new ExecutorDriver(executor)
    const connection = await driver.acquireConnection()
    const result = await connection.executeQuery<{ ok: boolean }>({
      query: { kind: 'SelectQueryNode' },
      sql: 'select 1',
      parameters: [],
    } as never)
    expect(result.rows).toEqual([{ ok: true }])
  })

  it('routes a write through execute and reports affected rows', async () => {
    const { ExecutorDriver } = await import('../src/kysely-driver')
    const driver = new ExecutorDriver(executor)
    const connection = await driver.acquireConnection()
    const result = await connection.executeQuery({
      query: { kind: 'InsertQueryNode' },
      sql: 'insert into t values (1)',
      parameters: [],
    } as never)
    expect(result.numAffectedRows).toBe(1n)
    expect(result.rows).toEqual([])
  })

  it('refuses to own a transaction', async () => {
    const { ExecutorDriver } = await import('../src/kysely-driver')
    const driver = new ExecutorDriver(executor)
    const connection = await driver.acquireConnection()
    await expect(driver.beginTransaction(connection, {} as never)).rejects.toThrowError(
      expect.objectContaining({ code: 'TRANSACTION_OWNED_BY_HOST' }),
    )
  })
})
