// snippet:start
import { DatabaseSync } from 'node:sqlite'
import {
  createErp,
  createOutboxRelay,
  ctx,
  nodeSqliteExecutor,
  nodeSqliteTransactions,
  parties,
} from 'pimacore'
import { expect, it } from 'vitest'

const sqlite = new DatabaseSync(':memory:')
const db = nodeSqliteExecutor(sqlite)

const erp = await createErp({
  db,
  // Every command called on this handle runs in a transaction of its own.
  transactions: nodeSqliteTransactions(sqlite),
  modules: [parties()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })
await erp.parties.create(me, { kind: 'person', displayName: 'Amina Nakato', roles: ['customer'] })

// Every command also wrote an event to the outbox. A relay delivers it after commit.
const delivered: string[] = []
const relay = createOutboxRelay({
  db,
  engine: 'sqlite',
  publish: async (event) => {
    delivered.push(event.type)
  },
})
const run = await relay.runOnce()
// snippet:end

it('delivers the committed events', () => {
  expect(run.published).toBeGreaterThan(0)
  expect(delivered.length).toBe(run.published)
})
