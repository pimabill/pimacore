import { createClient } from '@pimacore/client'
import { createHttpHandler } from '@pimacore/http'
import {
  approvals,
  catalog,
  createErp,
  documents,
  ledger,
  Money,
  ctx as makeCtx,
  type PimaCoreOperations,
  parties,
  payments,
  type SqlExecutor,
  settings,
} from 'pimacore'

/**
 * The whole business flow, then the HTTP handler and typed client against
 * it, on whatever runtime imports this file. Throws on the first mismatch.
 */
export async function runFlow(runtime: string, executor: SqlExecutor): Promise<void> {
  const erp = await createErp({
    db: executor,
    modules: [ledger(), parties(), catalog(), approvals(), documents(), payments(), settings()],
  })
  await erp.migrate()

  const permissions = erp.describe().permissions
  const maker = makeCtx({ actor: { id: 'u_maker', type: 'user' }, permissions })
  const checker = makeCtx({ actor: { id: 'u_checker', type: 'user' }, permissions })

  const account = (code: string, name: string, type: 'asset' | 'income' | 'liability') =>
    erp.ledger.createAccount(maker, {
      code,
      name,
      type,
      normalBalance: type === 'asset' ? 'debit' : 'credit',
      currency: 'UGX',
    })
  const bank = await account('1010', 'Bank', 'asset')
  const suspense = await account('1900', 'Payment suspense', 'asset')
  const receivables = await account('1200', 'Receivables', 'asset')
  const revenue = await account('4000', 'Revenue', 'income')
  const vat = await account('2200', 'VAT payable', 'liability')
  await erp.ledger.createPeriod(maker, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
  await erp.settings.set(maker, 'payments.bank_account_id', bank.id)
  await erp.settings.set(maker, 'payments.suspense_account_id', suspense.id)
  await erp.documents.createTaxCode(maker, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
  await erp.documents.createPostingRule(maker, {
    documentType: 'invoice',
    legs: [
      { role: 'receivable', accountId: receivables.id, direction: 'debit' },
      { role: 'revenue', accountId: revenue.id, direction: 'credit' },
      { role: 'tax', accountId: vat.id, direction: 'credit' },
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
    displayName: 'Runtime Customer Ltd',
    roles: ['customer'],
  })
  const draft = await erp.documents.createDraft(maker, 'invoice', {
    partyId: customer.id,
    currency: 'UGX',
    occurredOn: '2026-06-15',
    idempotencyKey: 'invoice-1',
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
  await erp.documents.approve(checker, draft.id)
  const posted = await erp.documents.post(maker, draft.id)
  const payment = await erp.payments.record(maker, {
    partyId: customer.id,
    direction: 'in',
    amount: posted.total,
    occurredOn: '2026-06-16',
    method: 'bank',
    idempotencyKey: 'receipt-1',
  })
  await erp.payments.allocate(maker, payment.id, [{ documentId: draft.id, amount: posted.total }])

  const bankBalance = await erp.ledger.balanceAsOf(maker, bank.id, '2026-12-31')
  check(bankBalance.amount === '118000', `bank is ${bankBalance.amount}`)
  check((await erp.audit.verify(maker)).valid, 'audit trail verifies')
  check((await erp.verify(maker)).valid, 'every module verifies')

  // Over HTTP, through the typed client, without a network.
  const handler = createHttpHandler(erp, {
    basePath: '/api/erp',
    context: () => maker,
    transaction: async (work) => {
      await executor.execute('begin')
      try {
        const result = await work(executor)
        await executor.execute('commit')
        return result
      } catch (error) {
        await executor.execute('rollback')
        throw error
      }
    },
  })
  const client = createClient<PimaCoreOperations>({
    baseUrl: 'http://runtime.test/api/erp',
    fetch: async (input, init) => handler(new Request(input, init)),
  })
  const sheet = await client.run('ledger.report.balance_sheet', {
    asOf: '2026-12-31',
    currency: 'UGX',
  })
  check(sheet.balanced && sheet.assets.total === '118000', 'balance sheet over HTTP')
  const created = await client.run('parties.party.create', {
    kind: 'person',
    displayName: 'Over HTTP',
    roles: ['supplier'],
  })
  check(created.displayName === 'Over HTTP', 'command over HTTP')
  const refused = await client
    .run('ledger.journal.post', {
      occurredOn: '2026-07-01',
      currency: 'UGX',
      idempotencyKey: 'unbalanced',
      lines: [
        { accountId: bank.id, amount: Money.of(1n, 'UGX') },
        { accountId: revenue.id, amount: Money.of(-2n, 'UGX') },
      ],
    })
    .then(
      () => null,
      (error: unknown) => error,
    )
  check(
    refused instanceof Error && 'code' in refused && refused.code === 'JOURNAL_UNBALANCED',
    `refused journal: ${String(refused)}`,
  )

  console.log(`${runtime}: flow, audit, verify, HTTP and client all pass`)
}

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`Runtime check failed: ${what}`)
}
