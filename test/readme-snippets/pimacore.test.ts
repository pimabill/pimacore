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

// A real app grants each role only the permissions it needs.
const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const account = (code: string, name: string, type: 'asset' | 'income' | 'liability') =>
  erp.ledger.createAccount(me, {
    code,
    name,
    type,
    normalBalance: type === 'asset' ? 'debit' : 'credit',
    currency: 'UGX',
  })
const receivables = await account('1200', 'Receivables', 'asset')
const revenue = await account('4000', 'Revenue', 'income')
const vat = await account('2200', 'VAT payable', 'liability')

await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.documents.createTaxCode(me, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
await erp.documents.createPostingRule(me, {
  documentType: 'invoice',
  legs: [
    { role: 'receivable', accountId: receivables.id, direction: 'debit' },
    { role: 'revenue', accountId: revenue.id, direction: 'credit' },
    { role: 'tax', accountId: vat.id, direction: 'credit' },
  ],
})

const customer = await erp.parties.create(me, {
  kind: 'organisation',
  displayName: 'Gate Customer Ltd',
  roles: ['customer'],
})
const invoice = await erp.documents.issueInvoice(me, {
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
// snippet:end

it('posts the invoice and the books balance', async () => {
  expect(invoice.status).toBe('posted')
  expect(invoice.total).toEqual(Money.of(118_000n, 'UGX'))
  const trial = await erp.ledger.trialBalance(me, '2026-12-31')
  expect(trial.length).toBe(3)
  expect((await erp.audit.verify(me)).valid).toBe(true)
})
