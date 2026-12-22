// snippet:start
import { DatabaseSync } from 'node:sqlite'
import { catalog, createErp, ctx, Money, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [catalog()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const flour = await erp.catalog.create(me, {
  code: 'FLOUR',
  name: 'Wheat flour',
  unit: 'kg',
  unitPrice: Money.of(4_500n, 'UGX'),
})

// Flour is also bought by the 50 kg bag. Quantities convert exactly.
await erp.catalog.defineItemUnit(me, flour.id, { unit: 'bag', factor: '50' })
const kilos = await erp.catalog.toBase(me, flour.id, '3', 'bag')
// snippet:end

it('converts bags to kilos', () => {
  expect(kilos).toBe('150')
})
