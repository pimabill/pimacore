// snippet:start
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, nodeSqliteExecutor, settings } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [settings()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

await erp.settings.set(me, 'invoice.footer', 'Thank you for your business')
const footer = await erp.settings.get(me, 'invoice.footer')

// Gapless numbers for any series you name.
const first = await erp.settings.nextNumber(me, 'receipt')
const second = await erp.settings.nextNumber(me, 'receipt')
// snippet:end

it('stores values and numbers', () => {
  expect(footer).toBe('Thank you for your business')
  expect([first, second]).toEqual(['000001', '000002'])
})
