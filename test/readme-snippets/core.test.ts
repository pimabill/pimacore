// snippet:start
import { DatabaseSync } from 'node:sqlite'
import { ctx, defineCommand, defineModule, isErpError, Money, s } from '@pimacore/core'
import { createErp, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

// One command: validated input, a declared permission, an audit entry.
const recordTip = defineCommand({
  name: 'tips.tip.record',
  permission: 'tips.write',
  description: 'Record a tip.',
  input: s.object({ amount: s.money({ positive: true }) }),
  async handler(cx, input) {
    const id = `tip-${input.amount.amount}`
    cx.audit({
      action: 'tips.tip_recorded',
      entityType: 'tip',
      entityId: id,
      changes: { amount: { from: null, to: input.amount.amount.toString() } },
    })
    return { id, amount: input.amount }
  },
})

const tips = defineModule({
  id: 'tips',
  version: '0.1.0',
  dependsOn: ['audit'],
  services: {},
  commands: [recordTip],
  permissions: ['tips.write'],
})

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [tips],
})
await erp.migrate()

const waiter = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: ['tips.write'] })
const tip = await erp.execute('tips.tip.record', waiter, { amount: Money.of(5_000n, 'UGX') })

// Without the permission the command refuses, with a code and a fix.
const guest = ctx({ actor: { id: 'u_2', type: 'user' }, permissions: [] })
const refused = await erp
  .execute('tips.tip.record', guest, { amount: Money.of(5_000n, 'UGX') })
  .catch((error: unknown) => error)
// snippet:end

it('runs the command and refuses the guest', () => {
  expect(tip).toMatchObject({ id: 'tip-5000' })
  expect(isErpError(refused) && refused.code).toBe('FORBIDDEN')
})
