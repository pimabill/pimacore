// snippet:start
import { DatabaseSync } from 'node:sqlite'
import {
  catalog,
  createErp,
  ctx,
  inventory,
  ledger,
  Money,
  nodeSqliteExecutor,
  settings,
} from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger(), catalog(), settings(), inventory({ fromDocuments: false })],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

// Stock moves post to the ledger, so the accounts must exist.
const account = (code: string, name: string, type: 'asset' | 'expense') =>
  erp.ledger.createAccount(me, {
    code,
    name,
    type,
    normalBalance: 'debit',
    currency: 'UGX',
  })
const stockOnHand = await account('1300', 'Stock on hand', 'asset')
const costOfSales = await account('5000', 'Cost of sales', 'expense')
const stockLosses = await account('5100', 'Stock losses and gains', 'expense')
const purchases = await account('5200', 'Purchases', 'expense')
await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.settings.set(me, 'inventory.asset_account_id', stockOnHand.id)
await erp.settings.set(me, 'inventory.cogs_account_id', costOfSales.id)
await erp.settings.set(me, 'inventory.adjustment_account_id', stockLosses.id)
await erp.settings.set(me, 'inventory.purchases_account_id', purchases.id)

const store = await erp.inventory.createLocation(me, { code: 'KLA', name: 'Kampala store' })
const router = await erp.catalog.create(me, {
  code: 'HW-RTR',
  name: 'Wireless router',
  unit: 'unit',
  unitPrice: Money.of(450_000n, 'UGX'),
})
await erp.inventory.track(me, router.id)

await erp.inventory.receive(me, {
  locationId: store.id,
  occurredOn: '2026-07-02',
  lines: [{ itemId: router.id, quantity: '10', unitCost: Money.of(300_000n, 'UGX') }],
  idempotencyKey: 'grn-0412',
})
await erp.inventory.issue(me, {
  locationId: store.id,
  occurredOn: '2026-07-03',
  lines: [{ itemId: router.id, quantity: '4' }],
  idempotencyKey: 'job-1182',
})

const [stock] = await erp.inventory.items(me, [router.id])
// snippet:end

it('keeps six routers worth UGX 1,800,000', () => {
  expect(stock?.quantity).toBe('6')
  expect(stock?.value).toEqual(Money.of(1_800_000n, 'UGX'))
})
