// snippet:start
import { DatabaseSync } from 'node:sqlite'
import { approvals, createErp, ctx, Money, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [approvals()],
})
await erp.migrate()

const maker = ctx({ actor: { id: 'u_maker', type: 'user' }, permissions: erp.permissions })
const checker = ctx({ actor: { id: 'u_checker', type: 'user' }, permissions: erp.permissions })

// Anything of UGX 1,000,000 or more needs one approver.
await erp.approvals.createRule(maker, {
  entityType: 'purchase',
  threshold: Money.of(1_000_000n, 'UGX'),
  approverCount: 1,
  roles: [],
})

const request = await erp.approvals.request(
  maker,
  'purchase',
  'purchase-77',
  Money.of(2_500_000n, 'UGX'),
)
const decided = await erp.approvals.decide(checker, request.id, 'approve', 'Looks right')
// snippet:end

it('needs a second person', async () => {
  expect(decided.status).toBe('approved')
  await expect(erp.approvals.decide(maker, request.id, 'approve')).rejects.toBeDefined()
})
