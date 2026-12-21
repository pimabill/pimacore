import type { TransactionRunner } from '@pimacore/core'
import { type DrizzleLikeTransactionDatabase, drizzleTransactions } from '@pimacore/storage/drizzle'
import { engineUrls, openMysql, openPostgres } from '@pimacore/test-kit'
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { createPool } from 'mysql2/promise'
import pg from 'pg'
import { describe, expect, it } from 'vitest'

/**
 * drizzleTransactions on a pool of one connection: commit, rollback on a
 * throw, and the next call still gets the connection back.
 */
async function exercise(
  runner: TransactionRunner,
  mark: string,
  rows: () => Promise<readonly string[]>,
) {
  await runner.transaction((tx) =>
    tx.execute(`insert into runner_t (id) values (${mark})`, ['committed']),
  )
  await expect(
    runner.transaction(async (tx) => {
      await tx.execute(`insert into runner_t (id) values (${mark})`, ['rolled-back'])
      throw new Error('boom')
    }),
  ).rejects.toThrow('boom')
  await expect(
    runner.transaction(async (tx) => {
      await tx.execute('insert into no_such_table (id) values (1)')
    }),
  ).rejects.toThrow()
  await runner.transaction((tx) =>
    tx.execute(`insert into runner_t (id) values (${mark})`, ['after-error']),
  )
  expect(await rows()).toEqual(['after-error', 'committed'])
}

describe('drizzleTransactions', () => {
  it.skipIf(engineUrls.postgres === undefined)(
    'works on PostgreSQL through node-postgres',
    async () => {
      const url = engineUrls.postgres
      if (url === undefined) return
      const scratch = await openPostgres(url)
      const pool = new pg.Pool({
        connectionString: url,
        max: 1,
        connectionTimeoutMillis: 10_000,
        options: `-c search_path=${scratch.schema}`,
      })
      try {
        await scratch.executor.execute('create table runner_t (id varchar(64) primary key)')
        const db = drizzlePg({ client: pool }) as unknown as DrizzleLikeTransactionDatabase
        await exercise(drizzleTransactions(db, 'postgres'), '$1', async () =>
          (await scratch.executor.query<{ id: string }>('select id from runner_t order by id')).map(
            (row) => row.id,
          ),
        )
      } finally {
        await pool.end()
        await scratch.close()
      }
    },
    60_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'works on MySQL through mysql2',
    async () => {
      const url = engineUrls.mysql
      if (url === undefined) return
      const scratch = await openMysql(url)
      const parsed = new URL(url)
      const pool = createPool({
        host: parsed.hostname,
        port: Number(parsed.port || 3306),
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
        database: scratch.database,
        allowPublicKeyRetrieval: true,
        connectionLimit: 1,
      })
      try {
        await scratch.executor.execute('create table runner_t (id varchar(64) primary key)')
        const db = drizzleMysql({ client: pool }) as unknown as DrizzleLikeTransactionDatabase
        await exercise(drizzleTransactions(db, 'mysql'), '?', async () =>
          (await scratch.executor.query<{ id: string }>('select id from runner_t order by id')).map(
            (row) => row.id,
          ),
        )
      } finally {
        await pool.end()
        await scratch.close()
      }
    },
    60_000,
  )
})
