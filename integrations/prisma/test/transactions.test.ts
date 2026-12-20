import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DialectKind, TransactionRunner } from '@pimacore/core'
import { prismaTransactions } from '@pimacore/storage'
import { engineUrls, openMysql, openPostgres } from '@pimacore/test-kit'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { PrismaPg } from '@prisma/adapter-pg'
import { describe, expect, it } from 'vitest'
import { PrismaClient as MysqlClient } from '../generated/mysql/client'
import { PrismaClient as PostgresClient } from '../generated/postgres/client'
import { PrismaClient as SqliteClient } from '../generated/sqlite/client'

type Prisma = PostgresClient | MysqlClient | SqliteClient

/** prismaTransactions on each engine: commit, rollback on a throw, and the next call still works. */
async function exercise(prisma: Prisma, dialect: DialectKind) {
  const runner: TransactionRunner = prismaTransactions(prisma as PostgresClient, dialect)
  const mark = dialect === 'postgres' ? '$1' : '?'
  await prisma.$executeRawUnsafe('create table runner_t (id varchar(64) primary key)')
  await runner.transaction((tx) =>
    tx.execute(`insert into runner_t (id) values (${mark})`, ['committed']),
  )
  await expect(
    runner.transaction(async (tx) => {
      await tx.execute(`insert into runner_t (id) values (${mark})`, ['rolled-back'])
      throw new Error('boom')
    }),
  ).rejects.toThrow('boom')
  await runner.transaction((tx) =>
    tx.execute(`insert into runner_t (id) values (${mark})`, ['after-error']),
  )
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>('select id from runner_t order by id')
  expect(rows.map((row) => row.id)).toEqual(['after-error', 'committed'])
}

describe('prismaTransactions', () => {
  it('works on SQLite', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pimacore-prisma-tx-'))
    const prisma = new SqliteClient({
      adapter: new PrismaBetterSqlite3({ url: `file:${path.join(dir, 'app.db')}` }),
    })
    try {
      await exercise(prisma, 'sqlite')
    } finally {
      await prisma.$disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'works on PostgreSQL',
    async () => {
      const url = engineUrls.postgres
      if (url === undefined) return
      const scratch = await openPostgres(url)
      const prisma = new PostgresClient({
        adapter: new PrismaPg({
          connectionString: url,
          options: `-c search_path=${scratch.schema}`,
        }),
      })
      try {
        await exercise(prisma, 'postgres')
      } finally {
        await prisma.$disconnect()
        await scratch.close()
      }
    },
    60_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'works on MySQL',
    async () => {
      const url = engineUrls.mysql
      if (url === undefined) return
      const scratch = await openMysql(url)
      const parsed = new URL(url)
      const prisma = new MysqlClient({
        adapter: new PrismaMariaDb(
          {
            host: parsed.hostname,
            port: Number(parsed.port || 3306),
            user: decodeURIComponent(parsed.username),
            password: decodeURIComponent(parsed.password),
            database: scratch.database,
            allowPublicKeyRetrieval: true,
          },
          { useTextProtocol: true },
        ),
      })
      try {
        await exercise(prisma, 'mysql')
      } finally {
        await prisma.$disconnect()
        await scratch.close()
      }
    },
    60_000,
  )
})
