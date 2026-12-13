import { DatabaseSync } from 'node:sqlite'
import {
  approvals,
  catalog,
  createErp,
  documents,
  ledger,
  Money,
  ctx as makeCtx,
  nodeSqliteExecutor,
  parties,
  payments,
  settings,
} from 'pimacore'

/**
 * The quickstart: the full business flow over in-memory SQLite.
 *
 * One umbrella `createErp` installs audit/fields and wires the outbox;
 * `erp.migrate()` applies every module's migrations. A UGX invoice is
 * drafted by a maker, approved by a checker (maker-checker), posted through
 * a versioned posting rule, paid through suspense, and the books reconcile.
 */

const executor = nodeSqliteExecutor(new DatabaseSync(':memory:'))
const erp = await createErp({
  db: executor,
  modules: [ledger(), parties(), catalog(), approvals(), documents(), payments(), settings()],
})
await erp.migrate()

const PERMISSIONS = [
  'ledger.read',
  'ledger.post',
  'ledger.reverse',
  'ledger.account.write',
  'ledger.period.write',
  'parties.read',
  'parties.write',
  'documents.read',
  'documents.write',
  'documents.submit',
  'documents.post',
  'documents.void',
  'approvals.read',
  'approvals.request',
  'approvals.decide',
  'approvals.rules',
  'payments.read',
  'payments.write',
  'payments.allocate',
  'settings.read',
  'settings.write',
  'audit.read',
  'audit.verify',
]
const maker = makeCtx({
  actor: { id: 'u_maker', type: 'user', displayName: 'Maker' },
  permissions: PERMISSIONS,
})
const checker = makeCtx({
  actor: { id: 'u_checker', type: 'user', displayName: 'Checker' },
  permissions: PERMISSIONS,
})

// Chart of accounts, the 2026 period, and where payments settle.
const bank = await erp.ledger.createAccount(maker, {
  code: '1010',
  name: 'Bank',
  type: 'asset',
  normalBalance: 'debit',
  currency: 'UGX',
})
const suspense = await erp.ledger.createAccount(maker, {
  code: '1900',
  name: 'Payment suspense',
  type: 'asset',
  normalBalance: 'debit',
  currency: 'UGX',
})
const receivables = await erp.ledger.createAccount(maker, {
  code: '1200',
  name: 'Receivables',
  type: 'asset',
  normalBalance: 'debit',
  currency: 'UGX',
})
const revenue = await erp.ledger.createAccount(maker, {
  code: '4000',
  name: 'Consulting revenue',
  type: 'income',
  normalBalance: 'credit',
  currency: 'UGX',
})
const vatPayable = await erp.ledger.createAccount(maker, {
  code: '2200',
  name: 'VAT payable',
  type: 'liability',
  normalBalance: 'credit',
  currency: 'UGX',
})
await erp.ledger.createPeriod(maker, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.settings.set(maker, 'payments.bank_account_id', bank.id)
await erp.settings.set(maker, 'payments.suspense_account_id', suspense.id)

// Tax code, posting rule (no silent defaults), and an approval rule: one
// checker above a zero threshold means every invoice needs approval.
await erp.documents.createTaxCode(maker, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
await erp.documents.createPostingRule(maker, {
  documentType: 'invoice',
  legs: [
    { role: 'receivable', accountId: receivables.id, direction: 'debit' },
    { role: 'revenue', accountId: revenue.id, direction: 'credit' },
    { role: 'tax', accountId: vatPayable.id, direction: 'credit' },
  ],
})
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

// Draft → submit → approve → post. UGX has exponent 0 (whole shillings).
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
const request = await erp.approvals.findForEntity(maker, 'document', draft.id)
if (request === null) throw new Error('approval request missing')
await erp.approvals.decide(checker, request.id, 'approve', 'looks good')
const posted = await erp.documents.post(maker, draft.id)
console.log(
  'invoice    %s %s %s total %s (journal %s)',
  posted.series,
  posted.number,
  posted.status,
  posted.total,
  posted.journalId,
)

// Receive the money through suspense, then allocate it against the invoice.
const payment = await erp.payments.record(maker, {
  partyId: customer.id,
  direction: 'in',
  amount: posted.total,
  occurredOn: '2026-06-16',
  method: 'bank',
  idempotencyKey: 'receipt-1042',
})
await erp.payments.allocate(maker, payment.id, [{ documentId: draft.id, amount: posted.total }])

const paid = await erp.documents.get(maker, draft.id)
console.log('payment    %s allocated, invoice now %s', payment.id.slice(0, 8), paid.status)
console.log('bank       %s', (await erp.ledger.balanceAsOf(maker, bank.id, '2026-12-31')).amount)
console.log(
  'receivable %s',
  (await erp.ledger.balanceAsOf(maker, receivables.id, '2026-12-31')).amount,
)
console.log('audit      %s', JSON.stringify(await erp.audit.verify(maker)))
console.log('trial      %s', JSON.stringify(await erp.ledger.trialBalance(maker, '2026-12-31')))
