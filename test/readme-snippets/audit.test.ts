// snippet:start
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [],
})
await erp.migrate()

const me = ctx({
  actor: { id: 'u_1', type: 'user' },
  permissions: ['audit.read', 'audit.write', 'audit.verify'],
})

// The built-in modules audit themselves. Record events for your own records too.
await erp.audit.record(me, {
  action: 'order.shipped',
  entityType: 'order',
  entityId: 'order-8812',
  changes: { status: { from: 'packed', to: 'shipped' } },
})

const timeline = await erp.audit.timeline(me, 'order', 'order-8812')
const verified = await erp.audit.verify(me)
// snippet:end

it('records, lists and verifies the trail', () => {
  expect(timeline).toHaveLength(1)
  expect(timeline[0]).toMatchObject({ action: 'order.shipped', actorId: 'u_1' })
  expect(verified.valid).toBe(true)
})
