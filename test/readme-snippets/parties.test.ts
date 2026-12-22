// snippet:start
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, nodeSqliteExecutor, parties } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [parties()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const acme = await erp.parties.create(me, {
  kind: 'organisation',
  displayName: 'Acme Ltd',
  taxId: '1000000000',
  roles: ['customer'],
})
await erp.parties.addRole(me, acme.id, 'supplier')
await erp.parties.addContact(me, acme.id, { kind: 'email', value: 'accounts@example.com' })

const customers = await erp.parties.list(me, { role: 'customer' })
// snippet:end

it('keeps one record with two roles', () => {
  expect(customers.map((party) => party.id)).toEqual([acme.id])
})
