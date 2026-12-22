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
  permissions: ['fields.read', 'fields.write', 'fields.define'],
})

await erp.fields.defineField(me, {
  entityType: 'party',
  key: 'loyalty_tier',
  label: 'Loyalty tier',
  type: 'enum',
  options: ['bronze', 'silver', 'gold'],
})

await erp.fields.setValues(me, 'party', 'party-1', { loyalty_tier: 'gold' })
const values = await erp.fields.getValues(me, 'party', 'party-1')
// snippet:end

it('stores a typed value', () => {
  expect(values).toEqual({ loyalty_tier: 'gold' })
})
