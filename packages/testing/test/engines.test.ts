import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Money } from '@pimacore/core'
import { pgExecutor } from '@pimacore/storage'
import { engineUrls, openMysql, openPostgres, type PostgresTestDatabase } from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { readVectors, runVector } from '../src/index'
import { bootConformance, type ConformanceErp, conformanceCtx } from './boot'

const vectorsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vectors')

const pgUrl = engineUrls.postgres
const mysqlUrl = engineUrls.mysql

interface BootedEngine {
  readonly erp: ConformanceErp
  cleanup(): Promise<void>
}

async function bootPostgres(url: string, guards: boolean): Promise<BootedEngine & PgHandles> {
  const db = await openPostgres(url)
  return {
    erp: await bootConformance(db, guards),
    pool: db.pool,
    schema: db.schema,
    cleanup: () => db.close(),
  }
}

interface PgHandles {
  /** For explicit-transaction concurrency tests on separate pooled connections. */
  readonly pool: PostgresTestDatabase['pool']
  readonly schema: string
}

async function bootMysql(url: string, guards: boolean): Promise<BootedEngine> {
  const db = await openMysql(url)
  return { erp: await bootConformance(db, guards), cleanup: () => db.close() }
}

async function runAllVectors(boot: (guards: boolean) => Promise<BootedEngine>, guards: boolean) {
  const vectors = await readVectors(vectorsDir)
  expect(vectors.length).toBeGreaterThanOrEqual(4)
  for (const vector of vectors) {
    const booted = await boot(guards)
    try {
      const result = await runVector(booted.erp.ledger, conformanceCtx(), vector)
      expect(result.journals).toBeGreaterThan(0)
    } finally {
      await booted.cleanup()
    }
  }
}

describe.skipIf(pgUrl === undefined)('conformance on postgres (PIMACORE_TEST_PG_URL)', () => {
  it('passes every vector with guards', async () => {
    if (pgUrl === undefined) return
    await runAllVectors((guards) => bootPostgres(pgUrl, guards), true)
  }, 180_000)

  it('passes every vector without guards (guardless profile)', async () => {
    if (pgUrl === undefined) return
    await runAllVectors((guards) => bootPostgres(pgUrl, guards), false)
  }, 180_000)

  it('serialises parallel postings and resolves same-key races by retry', async () => {
    if (pgUrl === undefined) return
    const booted = await bootPostgres(pgUrl, true)
    const { pool, schema } = booted
    const ctx = conformanceCtx('t_concurrent')
    try {
      const cash = await booted.erp.ledger.createAccount(ctx, {
        code: '1100',
        name: 'Cash',
        type: 'asset',
        normalBalance: 'debit',
        currency: 'USD',
      })
      const revenue = await booted.erp.ledger.createAccount(ctx, {
        code: '4000',
        name: 'Revenue',
        type: 'income',
        normalBalance: 'credit',
        currency: 'USD',
      })
      await booted.erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })

      const inTx = async <T>(run: (ledger: ConformanceErp['ledger']) => Promise<T>): Promise<T> => {
        const client = await pool.connect()
        try {
          await client.query('begin')
          await client.query(`set local search_path to "${schema}"`)
          const result = await run(booted.erp.withTx(pgExecutor(client)).ledger)
          await client.query('commit')
          return result
        } catch (error) {
          await client.query('rollback').catch(() => undefined)
          throw error
        } finally {
          client.release()
        }
      }

      const amount = Money.of(7_00n, 'USD')
      const post = (key: string) =>
        inTx((ledger) =>
          ledger.post(ctx, {
            occurredOn: '2026-06-15',
            currency: 'USD',
            idempotencyKey: key,
            lines: [
              { accountId: cash.id, amount },
              { accountId: revenue.id, amount: amount.negate() },
            ],
          }),
        )

      // Ten parallel postings against the locked counter: all succeed, no
      // duplicate numbers, balance is the exact sum.
      const keys = Array.from({ length: 10 }, (_, i) => `par-${i}`)
      const results = await Promise.all(keys.map((key) => post(key)))
      expect(new Set(results.map((r) => r.journal.number)).size).toBe(10)
      expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-12-31')).amount).toBe('7000')

      // Same key, same payload, concurrently: exactly one posts; the loser is
      // told to retry the whole transaction, and the retry replays.
      const settled = await Promise.allSettled([post('race-1'), post('race-1')])
      const fulfilled = settled.filter((s) => s.status === 'fulfilled')
      const rejected = settled.filter((s) => s.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      const reason = (rejected[0] as PromiseRejectedResult).reason as { code?: string }
      expect(reason.code).toBe('RETRYABLE_CONFLICT')
      const winnerId = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof post>>>)
        .value.journal.id
      const retried = await post('race-1')
      expect(retried.replayed).toBe(true)
      expect(retried.journal.id).toBe(winnerId)
      expect((await booted.erp.ledger.balanceAsOf(ctx, cash.id, '2026-12-31')).amount).toBe('7700')
    } finally {
      await booted.cleanup()
    }
  }, 180_000)
})

describe.skipIf(mysqlUrl === undefined)('conformance on mysql (PIMACORE_TEST_MYSQL_URL)', () => {
  it('passes every vector with guards', async () => {
    if (mysqlUrl === undefined) return
    await runAllVectors((guards) => bootMysql(mysqlUrl, guards), true)
  }, 180_000)

  it('passes every vector without guards (guardless profile)', async () => {
    if (mysqlUrl === undefined) return
    await runAllVectors((guards) => bootMysql(mysqlUrl, guards), false)
  }, 180_000)
})
