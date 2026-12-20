import { describe, expect, it } from 'vitest'
import { drizzleTransactions } from '../src/drizzle'
import {
  mysqlPoolTransactions,
  pgClientTransactions,
  pgPoolTransactions,
  prismaTransactions,
  sqliteTransactions,
} from '../src/transactions'

/** Statements a fake connection saw, and whether it was released or destroyed. */
function fakePg(options: { failOn?: string } = {}) {
  const sent: string[] = []
  const released: (Error | boolean | undefined)[] = []
  const client = {
    async query(text: string) {
      sent.push(text)
      if (text === options.failOn) throw new Error(`${text} failed`)
      return { rows: [], rowCount: 0 }
    },
    release(error?: Error | boolean) {
      released.push(error)
    },
  }
  return { sent, released, pool: { connect: async () => client }, client }
}

describe('pgPoolTransactions', () => {
  it('commits and releases the connection', async () => {
    const { sent, released, pool } = fakePg()
    await expect(
      pgPoolTransactions(pool).transaction(async (tx) => {
        await tx.execute('insert a')
        return 'ok'
      }),
    ).resolves.toBe('ok')
    expect(sent).toEqual(['begin', 'insert a', 'commit'])
    expect(released).toEqual([false])
  })

  it('rolls back, rethrows the original error and releases', async () => {
    const { sent, released, pool } = fakePg()
    await expect(
      pgPoolTransactions(pool).transaction(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(sent).toEqual(['begin', 'rollback'])
    expect(released).toEqual([false])
  })

  it('rolls back and releases when the commit fails', async () => {
    const { sent, released, pool } = fakePg({ failOn: 'commit' })
    await expect(pgPoolTransactions(pool).transaction(async () => 1)).rejects.toThrow(
      'commit failed',
    )
    expect(sent).toEqual(['begin', 'commit', 'rollback'])
    expect(released).toEqual([false])
  })

  it('releases when begin fails', async () => {
    const { sent, released, pool } = fakePg({ failOn: 'begin' })
    await expect(pgPoolTransactions(pool).transaction(async () => 1)).rejects.toThrow(
      'begin failed',
    )
    expect(sent).toEqual(['begin'])
    expect(released).toEqual([false])
  })

  it('destroys a connection that cannot roll back, and still reports the original error', async () => {
    const { released, pool } = fakePg({ failOn: 'rollback' })
    await expect(
      pgPoolTransactions(pool).transaction(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(released).toEqual([true])
  })
})

describe('pgClientTransactions', () => {
  it('runs transactions one after the other on the one client', async () => {
    const { sent, client } = fakePg()
    const runner = pgClientTransactions(client)
    await Promise.all([
      runner.transaction(async (tx) => {
        await tx.execute('insert a')
        await tx.execute('insert b')
      }),
      runner.transaction(async (tx) => {
        await tx.execute('insert c')
      }),
    ])
    expect(sent).toEqual(['begin', 'insert a', 'insert b', 'commit', 'begin', 'insert c', 'commit'])
  })

  it('goes on after a failed transaction', async () => {
    const { sent, client } = fakePg()
    const runner = pgClientTransactions(client)
    await expect(
      runner.transaction(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    await runner.transaction(async (tx) => {
      await tx.execute('insert a')
    })
    expect(sent).toEqual(['begin', 'rollback', 'begin', 'insert a', 'commit'])
  })
})

function fakeMysql(options: { failOn?: 'begin' | 'commit' | 'rollback' } = {}) {
  const seen: string[] = []
  const step = async (name: 'begin' | 'commit' | 'rollback') => {
    seen.push(name)
    if (name === options.failOn) throw new Error(`${name} failed`)
    return undefined
  }
  const connection = {
    async execute(sql: string): Promise<[unknown, unknown]> {
      seen.push(sql)
      return [{ affectedRows: 1 }, []]
    },
    async query(sql: string): Promise<[unknown, unknown]> {
      seen.push(sql)
      return [{ affectedRows: 0 }, []]
    },
    beginTransaction: () => step('begin'),
    commit: () => step('commit'),
    rollback: () => step('rollback'),
    release: () => {
      seen.push('release')
    },
    destroy: () => {
      seen.push('destroy')
    },
  }
  return { seen, pool: { getConnection: async () => connection } }
}

describe('mysqlPoolTransactions', () => {
  it('commits and releases the connection', async () => {
    const { seen, pool } = fakeMysql()
    await mysqlPoolTransactions(pool).transaction(async (tx) => {
      await tx.execute('insert a')
    })
    expect(seen).toEqual(['begin', 'insert a', 'commit', 'release'])
  })

  it('rolls back on a throw and releases', async () => {
    const { seen, pool } = fakeMysql()
    await expect(
      mysqlPoolTransactions(pool).transaction(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(seen).toEqual(['begin', 'rollback', 'release'])
  })

  it('releases when begin fails', async () => {
    const { seen, pool } = fakeMysql({ failOn: 'begin' })
    await expect(mysqlPoolTransactions(pool).transaction(async () => 1)).rejects.toThrow(
      'begin failed',
    )
    expect(seen).toEqual(['begin', 'release'])
  })

  it('destroys a connection that cannot roll back, and still reports the original error', async () => {
    const { seen, pool } = fakeMysql({ failOn: 'rollback' })
    await expect(
      mysqlPoolTransactions(pool).transaction(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(seen).toEqual(['begin', 'rollback', 'destroy'])
  })
})

describe('sqliteTransactions', () => {
  function fakeSqlite() {
    const sent: string[] = []
    const database = {
      prepare(sql: string) {
        return {
          all: () => [],
          run: () => {
            sent.push(sql)
            return { changes: 1 }
          },
        }
      },
    }
    return { sent, database }
  }

  it('begins immediately, commits, and rolls back on a throw', async () => {
    const { sent, database } = fakeSqlite()
    const runner = sqliteTransactions(database)
    await runner.transaction(async (tx) => {
      await tx.execute('insert a')
    })
    await expect(
      runner.transaction(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(sent).toEqual(['begin immediate', 'insert a', 'commit', 'begin immediate', 'rollback'])
  })
})

describe('prismaTransactions and drizzleTransactions', () => {
  it('hand the transaction client to the work, as an executor of the named dialect', async () => {
    const seen: string[] = []
    const tx = {
      $queryRawUnsafe: async <T>() => [] as T,
      $executeRawUnsafe: async (query: string) => {
        seen.push(query)
        return 1
      },
    }
    const client = { $transaction: <T>(run: (client: typeof tx) => Promise<T>) => run(tx) }
    const result = await prismaTransactions(client, 'postgres').transaction(async (executor) => {
      await executor.execute('insert a')
      return executor.dialect
    })
    expect(result).toBe('postgres')
    expect(seen).toEqual(['insert a'])
  })

  it('lets the work throw through the Prisma transaction', async () => {
    const client = {
      $transaction: <T>(run: (client: never) => Promise<T>) => run(undefined as never),
    }
    await expect(
      prismaTransactions(client, 'mysql').transaction(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
  })

  it('hands Drizzle its transaction as an executor of the named dialect', async () => {
    const tx = { all: () => [], run: () => ({ changes: 1 }) }
    const db = { transaction: <T>(run: (handle: typeof tx) => Promise<T>) => run(tx) }
    await expect(
      drizzleTransactions(db, 'sqlite').transaction(async (executor) => executor.dialect),
    ).resolves.toBe('sqlite')
  })
})
