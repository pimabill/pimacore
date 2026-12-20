import type { SqlExecutor, TransactionRunner } from '@pimacore/core'
import {
  type Mysql2LikePool,
  mysqlPoolTransactions,
  type PgLikePool,
  pgPoolTransactions,
} from '@pimacore/storage'
import { describe, expect, it } from 'vitest'
import { engineUrls, openMysql, openPostgres, openSqlite } from '../src/index'

/**
 * Each adapter's runner on the real engine: commit, rollback on a throw, and
 * the connection comes back to a pool of one even after an error.
 */

async function exercise(runner: TransactionRunner, placeholder: (n: number) => string) {
  const insert = (tx: SqlExecutor, id: string) =>
    tx.execute(`insert into runner_t (id) values (${placeholder(1)})`, [id])
  const ids = async () =>
    (
      await runner.transaction((tx) =>
        tx.query<{ id: string }>('select id from runner_t order by id'),
      )
    ).map((row) => row.id)

  await runner.transaction((tx) => insert(tx, 'committed'))
  await expect(
    runner.transaction(async (tx) => {
      await insert(tx, 'rolled-back')
      throw new Error('boom')
    }),
  ).rejects.toThrow('boom')
  // A statement error after a write, then the same single connection again.
  await expect(
    runner.transaction(async (tx) => {
      await insert(tx, 'first')
      await tx.execute('insert into no_such_table (id) values (1)')
    }),
  ).rejects.toThrow()
  await runner.transaction((tx) => insert(tx, 'after-errors'))
  expect(await ids()).toEqual(['after-errors', 'committed'])
}

describe('nodeSqliteTransactions', () => {
  it('commits, rolls back and serves the next call', async () => {
    const db = openSqlite()
    await db.executor.execute('create table runner_t (id text primary key)')
    await exercise(db.transactions, () => '?')
    await db.close()
  })

  it('runs overlapping transactions one after the other', async () => {
    const db = openSqlite()
    await db.executor.execute('create table runner_t (id text primary key)')
    await Promise.all(
      ['a', 'b', 'c'].map((id) =>
        db.transactions.transaction(async (tx) => {
          await tx.execute('insert into runner_t (id) values (?)', [id])
          await tx.query('select id from runner_t')
        }),
      ),
    )
    expect(await db.executor.query('select id from runner_t order by id')).toEqual([
      { id: 'a' },
      { id: 'b' },
      { id: 'c' },
    ])
    await db.close()
  })
})

describe.skipIf(engineUrls.postgres === undefined)('pgPoolTransactions on PostgreSQL', () => {
  it('commits, rolls back and releases the only connection', async () => {
    const url = engineUrls.postgres
    if (url === undefined) return
    const scratch = await openPostgres(url)
    const { Pool } = await import('pg')
    const pool = new Pool({
      connectionString: url,
      max: 1,
      connectionTimeoutMillis: 10_000,
      options: `-c search_path=${scratch.schema}`,
    })
    try {
      await scratch.executor.execute('create table runner_t (id varchar(64) primary key)')
      await exercise(pgPoolTransactions(pool as unknown as PgLikePool), (n) => `$${n}`)
      expect(pool.idleCount).toBe(1)
    } finally {
      await pool.end()
      await scratch.close()
    }
  })
})

describe.skipIf(engineUrls.mysql === undefined)('mysqlPoolTransactions on MySQL', () => {
  it('commits, rolls back and releases the only connection', async () => {
    const url = engineUrls.mysql
    if (url === undefined) return
    const scratch = await openMysql(url)
    const parsed = new URL(url)
    const { createPool } = await import('mysql2/promise')
    const pool = createPool({
      host: parsed.hostname,
      port: parsed.port === '' ? 3306 : Number.parseInt(parsed.port, 10),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: scratch.database,
      allowPublicKeyRetrieval: true,
      connectionLimit: 1,
      waitForConnections: true,
    })
    try {
      await scratch.executor.execute('create table runner_t (id varchar(64) primary key)')
      await exercise(mysqlPoolTransactions(pool as unknown as Mysql2LikePool), () => '?')
    } finally {
      await pool.end()
      await scratch.close()
    }
  })
})
