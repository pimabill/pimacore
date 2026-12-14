import { type Erp, Money } from '@pimacore/core'
import { type PaymentsErpModules, paymentsCtx } from './boot'

export interface BusinessFlowResult {
  readonly documentId: string
  readonly paymentId: string
  readonly journalIds: readonly string[]
}

/**
 * The end-to-end business flow, engine-agnostic: invoice → approve → pay → reverse.
 *
 * A UGX invoice for 100000 + 18% VAT is drafted by a maker, approved by a
 * checker (maker-checker), posted, paid in full through suspense, then the
 * whole chain is reversed (unallocate → void → reverse the receipt journal)
 * until every account is back to zero. The trial balance must reconcile
 * (debits equal credits) at the paid midpoint and be empty after reversal.
 */
export async function runBusinessFlow(erp: Erp<PaymentsErpModules>): Promise<BusinessFlowResult> {
  const maker = paymentsCtx('u_maker')
  const checker = paymentsCtx('u_checker')
  const system = paymentsCtx('u_maker')
  const currency = 'UGX'
  const occurredOn = '2026-06-15'

  const party = await erp.parties.create(system, {
    kind: 'organisation',
    displayName: 'Gate Customer',
    roles: ['customer'],
  })
  const bank = await erp.ledger.createAccount(system, {
    code: '1010',
    name: 'Bank',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const suspense = await erp.ledger.createAccount(system, {
    code: '1900',
    name: 'Payment suspense',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const receivable = await erp.ledger.createAccount(system, {
    code: '1100',
    name: 'Receivables',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const revenue = await erp.ledger.createAccount(system, {
    code: '4000',
    name: 'Revenue',
    type: 'income',
    normalBalance: 'credit',
    currency,
  })
  const tax = await erp.ledger.createAccount(system, {
    code: '2200',
    name: 'VAT payable',
    type: 'liability',
    normalBalance: 'credit',
    currency,
  })
  await erp.ledger.createPeriod(system, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
  await erp.settings.set(system, 'payments.bank_account_id', bank.id)
  await erp.settings.set(system, 'payments.suspense_account_id', suspense.id)
  await erp.documents.createTaxCode(system, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
  await erp.documents.createPostingRule(system, {
    documentType: 'invoice',
    legs: [
      { role: 'receivable', accountId: receivable.id, direction: 'debit' },
      { role: 'revenue', accountId: revenue.id, direction: 'credit' },
      { role: 'tax', accountId: tax.id, direction: 'credit' },
    ],
  })
  // Every document needs approval (threshold 0: nothing is below it).
  await erp.approvals.createRule(system, {
    entityType: 'document',
    threshold: Money.of(0n, currency),
    approverCount: 1,
    roles: [],
  })

  const balanceOf = async (accountId: string): Promise<string> =>
    (await erp.ledger.balanceAsOf(system, accountId, '2026-12-31', currency)).amount

  const assertReconciled = async (label: string): Promise<void> => {
    const rows = await erp.ledger.trialBalance(system, '2026-12-31')
    let debits = 0n
    let credits = 0n
    for (const row of rows) {
      if (row.currency !== currency)
        throw new Error(`${label}: unexpected currency ${row.currency}`)
      debits += BigInt(row.debit)
      credits += BigInt(row.credit)
    }
    if (debits !== credits) {
      throw new Error(`${label}: trial balance does not reconcile (${debits} != ${credits})`)
    }
  }

  const assertVerified = async (label: string): Promise<void> => {
    const result = await erp.verify(system)
    const checked = Object.keys(result.modules).sort().join(',')
    if (checked !== 'audit,documents,ledger,payments') {
      throw new Error(`${label}: erp.verify checked ${checked}`)
    }
    if (!result.valid) {
      throw new Error(
        `${label}: erp.verify failed: ${JSON.stringify(result, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`,
      )
    }
  }

  // 1. Draft → submit → approve → post.
  const draft = await erp.documents.createDraft(maker, 'invoice', {
    partyId: party.id,
    currency,
    occurredOn,
    idempotencyKey: 'e2e-invoice',
    lines: [
      { description: 'Consulting', quantity: '1', unitPrice: Money.fromDecimal('90000', currency) },
      { description: 'Travel', quantity: '1', unitPrice: Money.fromDecimal('20000', currency) },
    ],
  })
  // Corrected before it is submitted: one line, at the agreed price, with VAT.
  const corrected = await erp.documents.updateDraft(maker, draft.id, {
    lines: [
      {
        description: 'Consulting',
        quantity: '1',
        unitPrice: Money.fromDecimal('100000', currency),
        taxCode: 'VAT18',
      },
    ],
  })
  if (corrected.lines.length !== 1 || corrected.total.amount !== 118000n) {
    throw new Error(
      `draft edit gave ${corrected.lines.length} lines, total ${corrected.total.amount}`,
    )
  }
  const submitted = await erp.documents.submitForApproval(maker, draft.id)
  if (submitted.status !== 'pending_approval') {
    throw new Error(`expected pending_approval, got ${submitted.status}`)
  }
  const decided = await erp.documents.approve(checker, draft.id, 'gate approval')
  if (decided.status !== 'approved') throw new Error(`expected approved, got ${decided.status}`)
  const posted = await erp.documents.post(maker, draft.id)
  if (posted.status !== 'posted' || posted.journalId === null) {
    throw new Error('invoice did not post')
  }
  if (posted.total.amount !== 118000n) throw new Error(`unexpected total ${posted.total.amount}`)

  // 2. Receive and allocate the payment in full.
  const payment = await erp.payments.record(system, {
    partyId: party.id,
    direction: 'in',
    amount: Money.fromDecimal('118000', currency),
    occurredOn: '2026-06-16',
    method: 'bank',
    idempotencyKey: 'e2e-payment',
  })
  const allocated = await erp.payments.allocate(system, payment.id, [
    { documentId: draft.id, amount: Money.fromDecimal('118000', currency) },
  ])
  if (allocated.status !== 'allocated') throw new Error('payment did not fully allocate')
  const paidDoc = await erp.documents.get(system, draft.id)
  if (paidDoc.status !== 'paid') throw new Error(`expected paid, got ${paidDoc.status}`)

  // Midpoint: money is in the bank, receivable cleared, revenue+VAT recognised.
  const midpoint = new Map<string, string>([
    [bank.id, await balanceOf(bank.id)],
    [suspense.id, await balanceOf(suspense.id)],
    [receivable.id, await balanceOf(receivable.id)],
    [revenue.id, await balanceOf(revenue.id)],
    [tax.id, await balanceOf(tax.id)],
  ])
  const expectBalance = (accountId: string, expected: string, label: string): void => {
    const actual = midpoint.get(accountId)
    if (actual !== expected) throw new Error(`${label}: expected ${expected}, got ${actual ?? '?'}`)
  }
  expectBalance(bank.id, '118000', 'bank at midpoint')
  expectBalance(suspense.id, '0', 'suspense at midpoint')
  expectBalance(receivable.id, '0', 'receivable at midpoint')
  expectBalance(revenue.id, '-100000', 'revenue at midpoint')
  expectBalance(tax.id, '-18000', 'tax at midpoint')
  await assertReconciled('midpoint')
  await assertVerified('midpoint')

  // 3. Reverse the whole chain: unallocate, void (reverses invoice journal),
  //    then reverse the receipt journal at the ledger.
  await erp.payments.unallocate(system, payment.id, draft.id)
  const voided = await erp.documents.void(system, draft.id, 'e2e gate reversal')
  if (voided.status !== 'void') throw new Error('invoice did not void')
  await erp.ledger.reverse(system, payment.journalId, {
    idempotencyKey: 'e2e-reverse-receipt',
  })

  for (const [accountId, label] of [
    [bank.id, 'bank'],
    [suspense.id, 'suspense'],
    [receivable.id, 'receivable'],
    [revenue.id, 'revenue'],
    [tax.id, 'tax'],
  ] as const) {
    const balance = await balanceOf(accountId)
    if (balance !== '0') throw new Error(`${label} after reversal: expected 0, got ${balance}`)
  }
  const finalRows = await erp.ledger.trialBalance(system, '2026-12-31')
  if (finalRows.length !== 0) {
    throw new Error(`trial balance not empty after reversal: ${JSON.stringify(finalRows)}`)
  }
  const verification = await erp.audit.verify(system)
  if (!verification.valid) {
    throw new Error(`audit chain invalid after the flow: ${JSON.stringify(verification)}`)
  }
  await assertVerified('end')

  return {
    documentId: draft.id,
    paymentId: payment.id,
    journalIds: [posted.journalId, payment.journalId],
  }
}
