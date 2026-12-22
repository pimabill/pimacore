// snippet:start
import { DatabaseSync } from 'node:sqlite'
import {
  catalog,
  createErp,
  ctx,
  inventory,
  ledger,
  Money,
  manufacturing,
  nodeSqliteExecutor,
  settings,
} from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger(), catalog(), settings(), inventory({ fromDocuments: false }), manufacturing()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

// Production moves stock, so the stock accounts and a work in progress account must exist.
const account = (code: string, name: string, type: 'asset' | 'expense') =>
  erp.ledger.createAccount(me, {
    code,
    name,
    type,
    normalBalance: 'debit',
    currency: 'UGX',
  })
await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.settings.set(
  me,
  'inventory.asset_account_id',
  (await account('1300', 'Stock', 'asset')).id,
)
await erp.settings.set(
  me,
  'inventory.cogs_account_id',
  (await account('5000', 'Cost of sales', 'expense')).id,
)
await erp.settings.set(
  me,
  'inventory.adjustment_account_id',
  (await account('5100', 'Stock losses', 'expense')).id,
)
await erp.settings.set(
  me,
  'inventory.purchases_account_id',
  (await account('5200', 'Purchases', 'expense')).id,
)
await erp.settings.set(
  me,
  'manufacturing.wip_account_id',
  (await account('1350', 'Work in progress', 'asset')).id,
)

const mill = await erp.inventory.createLocation(me, { code: 'MILL', name: 'Mill store' })
const item = async (code: string, unit: string) => {
  const created = await erp.catalog.create(me, {
    code,
    name: code,
    unit,
    unitPrice: Money.of(1_000n, 'UGX'),
  })
  await erp.inventory.track(me, created.id)
  return created
}
const flour = await item('FLOUR', 'kg')
const yeast = await item('YEAST', 'kg')
const loaf = await item('LOAF', 'unit')

// A recipe: one run makes 10 loaves from 5 kg of flour and 0.1 kg of yeast.
await erp.manufacturing.createBom(me, {
  itemId: loaf.id,
  outputQuantity: '10',
  lines: [
    { componentItemId: flour.id, quantity: '5' },
    { componentItemId: yeast.id, quantity: '0.1' },
  ],
  activate: true,
})
const need = await erp.manufacturing.explodeBom(me, loaf.id, '100')

// Put the components on the shelf, then bake 100 loaves.
await erp.inventory.receive(me, {
  locationId: mill.id,
  occurredOn: '2026-09-01',
  lines: [
    { itemId: flour.id, quantity: '100', unitCost: Money.of(3_000n, 'UGX') },
    { itemId: yeast.id, quantity: '5', unitCost: Money.of(20_000n, 'UGX') },
  ],
  idempotencyKey: 'grn-1',
})
const order = await erp.manufacturing.planProduction(me, {
  itemId: loaf.id,
  locationId: mill.id,
  quantity: '100',
  idempotencyKey: 'plan-bake-1',
})
const done = await erp.manufacturing.completeProduction(me, {
  orderId: order.id,
  producedQuantity: '100',
  occurredOn: '2026-09-02',
  idempotencyKey: 'complete-bake-1',
})
// snippet:end

it('turns flour and yeast into loaves at their true cost', async () => {
  expect(need.components).toHaveLength(2)
  expect(done.status).toBe('completed')
  const [row] = await erp.inventory.items(me, [loaf.id])
  expect(row?.quantity).toBe('100')
  // 50 kg of flour at 3,000 plus 1 kg of yeast at 20,000.
  expect(row?.value).toEqual(Money.of(170_000n, 'UGX'))
})
