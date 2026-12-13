import { audit } from '@pimacore/audit'
import { type Ctx, FixedClock, type OutboxEvent, systemActor } from '@pimacore/core'
import { parties } from '@pimacore/parties'
import { createOutboxRelay } from '@pimacore/storage'
import {
  bootErp,
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'

const ctx: Ctx = {
  tenantId: 't_relay',
  actor: systemActor,
  permissions: new Set(['parties.write']),
}

async function exercise(db: TestDatabase): Promise<void> {
  const clock = new FixedClock('2026-06-15T12:00:00.000Z')
  try {
    const erp = await bootErp({ db, modules: [audit(), parties()], clock })
    const party = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'Ada',
      roles: ['customer'],
    })

    const delivered: OutboxEvent[] = []
    let failing = true
    const relay = createOutboxRelay({
      db: db.executor,
      engine: db.engine,
      clock,
      maxAttempts: 2,
      backoff: () => 60_000,
      publish: async (event) => {
        if (failing) throw new Error('broker down')
        delivered.push(event)
      },
    })

    // First failure: scheduled for retry in a minute, not before.
    expect(await relay.runOnce()).toEqual({ claimed: 1, published: 0, retried: 1, dead: 0 })
    expect(await relay.runOnce()).toEqual({ claimed: 0, published: 0, retried: 0, dead: 0 })
    clock.advance(60_000)
    // Second failure reaches maxAttempts: set aside.
    expect(await relay.runOnce()).toMatchObject({ claimed: 1, dead: 1 })
    const dead = await relay.dead()
    expect(dead.map((event) => event.type)).toEqual(['party.created'])

    failing = false
    expect(await relay.retry(ctx.tenantId, dead[0]?.id ?? '')).toBe(true)
    expect(await relay.runOnce()).toEqual({ claimed: 1, published: 1, retried: 0, dead: 0 })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      type: 'party.created',
      tenantId: ctx.tenantId,
      aggregateId: party.id,
      payload: { partyId: party.id },
      attempts: 1,
    })
    expect(await relay.runOnce()).toEqual({ claimed: 0, published: 0, retried: 0, dead: 0 })
    expect(await relay.dead()).toEqual([])
  } finally {
    await db.close()
  }
}

describe('outbox relay', () => {
  it('publishes, retries with backoff, sets aside and re-queues on SQLite', async () => {
    await exercise(openSqlite())
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'does the same on PostgreSQL',
    async () => {
      if (engineUrls.postgres !== undefined) await exercise(await openPostgres(engineUrls.postgres))
    },
    60_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'does the same on MySQL',
    async () => {
      if (engineUrls.mysql !== undefined) await exercise(await openMysql(engineUrls.mysql))
    },
    60_000,
  )
})
