// snippet:start
import { DatabaseSync } from 'node:sqlite'
import {
  approvals,
  createErp,
  ctx,
  documents,
  ledger,
  Money,
  nodeSqliteExecutor,
  parties,
} from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger(), parties(), approvals(), documents()],
})
await erp.migrate()

const maker = ctx({ actor: { id: 'u_maker', type: 'user' }, permissions: erp.permissions })
const checker = ctx({ actor: { id: 'u_checker', type: 'user' }, permissions: erp.permissions })

const account = (code: string, name: string, type: 'asset' | 'income' | 'liability') =>
  erp.ledger.createAccount(maker, {
    code,
    name,
    type,
    normalBalance: type === 'asset' ? 'debit' : 'credit',
    currency: 'UGX',
  })
const receivables = await account('1200', 'Receivables', 'asset')
const revenue = await account('4000', 'Revenue', 'income')
const vat = await account('2200', 'VAT payable', 'liability')

await erp.ledger.createPeriod(maker, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.documents.createTaxCode(maker, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
await erp.documents.createPostingRule(maker, {
  documentType: 'invoice',
  legs: [
    { role: 'receivable', accountId: receivables.id, direction: 'debit' },
    { role: 'revenue', accountId: revenue.id, direction: 'credit' },
    { role: 'tax', accountId: vat.id, direction: 'credit' },
  ],
})
// Every document needs one approver who is not the person who submitted it.
await erp.approvals.createRule(maker, {
  entityType: 'document',
  threshold: Money.of(0n, 'UGX'),
  approverCount: 1,
  roles: [],
})

const customer = await erp.parties.create(maker, {
  kind: 'organisation',
  displayName: 'Gate Customer Ltd',
  roles: ['customer'],
})
const draft = await erp.documents.createDraft(maker, 'invoice', {
  partyId: customer.id,
  currency: 'UGX',
  occurredOn: '2026-06-15',
  idempotencyKey: 'invoice-1042',
  lines: [
    {
      description: 'Consulting',
      quantity: '1',
      unitPrice: Money.fromDecimal('100000', 'UGX'),
      taxCode: 'VAT18',
    },
  ],
})
await erp.documents.submitForApproval(maker, draft.id)
await erp.documents.approve(checker, draft.id, 'Looks right')
const posted = await erp.documents.post(maker, draft.id)
// snippet:end

it('posts the approved invoice', () => {
  expect(posted.status).toBe('posted')
  expect(posted.number).toBe('000001')
})
