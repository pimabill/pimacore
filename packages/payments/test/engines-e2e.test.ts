import { type Erp, FixedClock } from '@pimacore/core'
import { bootErp, engineUrls, openMysql, openPostgres, type TestDatabase } from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { buildPaymentsModules, type PaymentsErpModules } from './boot'
import { runBusinessFlow } from './flow'

const pgUrl = engineUrls.postgres
const mysqlUrl = engineUrls.mysql
const fixedClock = new FixedClock('2026-06-15T12:00:00.000Z')

interface BootedEngine {
  readonly erp: Erp<PaymentsErpModules>
  cleanup(): Promise<void>
}

async function bootOn(db: TestDatabase, guards: boolean): Promise<BootedEngine> {
  const erp = await bootErp({
    db,
    modules: buildPaymentsModules(),
    clock: fixedClock,
    config: { profile: guards ? 'full' : 'guardless' },
  })
  return { erp, cleanup: () => db.close() }
}

const bootPostgres = async (url: string, guards: boolean) => bootOn(await openPostgres(url), guards)
const bootMysql = async (url: string, guards: boolean) => bootOn(await openMysql(url), guards)

describe.skipIf(pgUrl === undefined)('business flow on postgres (PIMACORE_TEST_PG_URL)', () => {
  it('runs the full business flow with guards', async () => {
    if (pgUrl === undefined) return
    const booted = await bootPostgres(pgUrl, true)
    try {
      const result = await runBusinessFlow(booted.erp)
      expect(result.paymentId).toBeTruthy()
    } finally {
      await booted.cleanup()
    }
  }, 180_000)

  it('runs the full business flow without guards (guardless profile)', async () => {
    if (pgUrl === undefined) return
    const booted = await bootPostgres(pgUrl, false)
    try {
      const result = await runBusinessFlow(booted.erp)
      expect(result.paymentId).toBeTruthy()
    } finally {
      await booted.cleanup()
    }
  }, 180_000)
})

describe.skipIf(mysqlUrl === undefined)('business flow on mysql (PIMACORE_TEST_MYSQL_URL)', () => {
  it('runs the full business flow with guards', async () => {
    if (mysqlUrl === undefined) return
    const booted = await bootMysql(mysqlUrl, true)
    try {
      const result = await runBusinessFlow(booted.erp)
      expect(result.paymentId).toBeTruthy()
    } finally {
      await booted.cleanup()
    }
  }, 180_000)

  it('runs the full business flow without guards (guardless profile)', async () => {
    if (mysqlUrl === undefined) return
    const booted = await bootMysql(mysqlUrl, false)
    try {
      const result = await runBusinessFlow(booted.erp)
      expect(result.paymentId).toBeTruthy()
    } finally {
      await booted.cleanup()
    }
  }, 180_000)
})
