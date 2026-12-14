import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { type BootedPayments, bootPayments, paymentsCtx } from './boot'

interface Setup {
  readonly partyId: string
  readonly otherPartyId: string
  readonly bankId: string
  readonly cashId: string
  readonly suspenseId: string
  readonly receivableId: string
  readonly revenueId: string
  readonly taxId: string
  readonly payableId: string
  readonly expenseId: string
}

async function setup(booted: BootedPayments, currency = 'UGX'): Promise<Setup> {
  const { erp } = booted
  const ctx = paymentsCtx()
  const party = await erp.parties.create(ctx, {
    kind: 'organisation',
    displayName: 'Buyer Ltd',
    roles: ['customer', 'supplier'],
  })
  const other = await erp.parties.create(ctx, {
    kind: 'organisation',
    displayName: 'Other Ltd',
    roles: ['customer'],
  })
  const bank = await erp.ledger.createAccount(ctx, {
    code: '1010',
    name: 'Bank',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const cash = await erp.ledger.createAccount(ctx, {
    code: '1000',
    name: 'Cash',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const suspense = await erp.ledger.createAccount(ctx, {
    code: '1900',
    name: 'Payment suspense',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const receivable = await erp.ledger.createAccount(ctx, {
    code: '1100',
    name: 'Receivables',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const revenue = await erp.ledger.createAccount(ctx, {
    code: '4000',
    name: 'Revenue',
    type: 'income',
    normalBalance: 'credit',
    currency,
  })
  const tax = await erp.ledger.createAccount(ctx, {
    code: '2200',
    name: 'VAT payable',
    type: 'liability',
    normalBalance: 'credit',
    currency,
  })
  const payable = await erp.ledger.createAccount(ctx, {
    code: '2100',
    name: 'Payables',
    type: 'liability',
    normalBalance: 'credit',
    currency,
  })
  const expense = await erp.ledger.createAccount(ctx, {
    code: '5000',
    name: 'Expenses',
    type: 'expense',
    normalBalance: 'debit',
    currency,
  })
  assertExpense(cash)
  await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
  await erp.settings.set(ctx, 'payments.bank_account_id', bank.id)
  await erp.settings.set(ctx, 'payments.cash_account_id', cash.id)
  await erp.settings.set(ctx, 'payments.suspense_account_id', suspense.id)
  await erp.documents.createTaxCode(ctx, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
  await erp.documents.createPostingRule(ctx, {
    documentType: 'invoice',
    legs: [
      { role: 'receivable', accountId: receivable.id, direction: 'debit' },
      { role: 'revenue', accountId: revenue.id, direction: 'credit' },
      { role: 'tax', accountId: tax.id, direction: 'credit' },
    ],
  })
  await erp.documents.createPostingRule(ctx, {
    documentType: 'bill',
    legs: [
      { role: 'expense', accountId: expense.id, direction: 'debit' },
      { role: 'payable', accountId: payable.id, direction: 'credit' },
    ],
  })
  return {
    partyId: party.id,
    otherPartyId: other.id,
    bankId: bank.id,
    cashId: cash.id,
    suspenseId: suspense.id,
    receivableId: receivable.id,
    revenueId: revenue.id,
    taxId: tax.id,
    payableId: payable.id,
    expenseId: expense.id,
  }
}

function assertExpense(account: { readonly id: string }): void {
  expect(account.id).toBeTruthy()
}

async function balance(
  booted: BootedPayments,
  accountId: string,
  currency = 'UGX',
): Promise<string> {
  return (await booted.erp.ledger.balanceAsOf(paymentsCtx(), accountId, '2026-12-31', currency))
    .amount
}

describe('payments service', () => {
  it('records an incoming payment through suspense, then allocates it to a paid invoice', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const { erp, payments } = booted
    const ctx = paymentsCtx()
    const s = await setup(booted)

    const invoice = await erp.documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-pay-1',
      lines: [
        {
          description: 'Work',
          quantity: '1',
          unitPrice: Money.fromDecimal('100000', 'UGX'),
          taxCode: 'VAT18',
        },
      ],
    })
    expect(invoice.total.amount).toBe(118000n)

    const payment = await payments.record(ctx, {
      partyId: s.partyId,
      direction: 'in',
      amount: Money.fromDecimal('118000', 'UGX'),
      occurredOn: '2026-06-16',
      method: 'bank',
      idempotencyKey: 'pay-in-1',
    })
    expect(payment.status).toBe('recorded')
    expect(payment.unallocated.amount).toBe(118000n)
    // Dr bank Cr suspense at record time.
    expect(await balance(booted, s.bankId)).toBe('118000')
    expect(await balance(booted, s.suspenseId)).toBe('-118000')
    expect(await balance(booted, s.receivableId)).toBe('118000')

    const allocated = await payments.allocate(ctx, payment.id, [
      { documentId: invoice.id, amount: Money.fromDecimal('118000', 'UGX') },
    ])
    expect(allocated.status).toBe('allocated')
    expect(allocated.allocated.amount).toBe(118000n)
    // Dr suspense Cr receivable clears both.
    expect(await balance(booted, s.suspenseId)).toBe('0')
    expect(await balance(booted, s.receivableId)).toBe('0')
    expect((await erp.documents.get(ctx, invoice.id)).status).toBe('paid')
  })

  it('describes payments in the ledger by party, method, reference and document', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const { erp, payments } = booted
    const ctx = paymentsCtx()
    const s = await setup(booted)
    const invoice = await erp.documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-memo',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(50000n, 'UGX') }],
    })
    const memo = async (journalId: string) => (await erp.ledger.getJournal(ctx, journalId)).memo

    const receipt = await payments.record(ctx, {
      partyId: s.partyId,
      direction: 'in',
      amount: Money.of(50000n, 'UGX'),
      occurredOn: '2026-06-16',
      method: 'bank',
      reference: 'EFT 77804',
      idempotencyKey: 'memo-in',
    })
    expect(await memo(receipt.journalId)).toBe('Receipt from Buyer Ltd by bank · EFT 77804')
    await payments.allocate(ctx, receipt.id, [
      { documentId: invoice.id, amount: Money.of(50000n, 'UGX') },
    ])
    const [allocation] = await payments.allocations(ctx, receipt.id)
    expect(await memo(allocation?.journalId ?? '')).toBe(
      `Receipt EFT 77804 allocated to ${invoice.series}-${invoice.number}`,
    )

    const out = await payments.record(ctx, {
      partyId: s.partyId,
      direction: 'out',
      amount: Money.of(1000n, 'UGX'),
      occurredOn: '2026-06-16',
      idempotencyKey: 'memo-out',
    })
    expect(await memo(out.journalId)).toBe('Payment to Buyer Ltd by bank')
  })

  it('record is idempotent by key and conflicts on a different payload', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const { payments } = booted
    const ctx = paymentsCtx()
    const s = await setup(booted)
    const input = {
      partyId: s.partyId,
      direction: 'in' as const,
      amount: Money.of(5000n, 'UGX'),
      occurredOn: '2026-06-16',
      method: 'cash' as const,
      idempotencyKey: 'pay-idem',
    }
    const first = await payments.record(ctx, input)
    const replay = await payments.record(ctx, input)
    expect(replay.id).toBe(first.id)
    expect(await balance(booted, s.cashId)).toBe('5000')
    await expect(
      payments.record(ctx, { ...input, amount: Money.of(6000n, 'UGX') }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    // Cash method resolves the cash account (not bank).
    expect(await balance(booted, s.bankId)).toBe('0')
  })

  it('supports partial allocation and unallocate reverses the allocation journal', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const { erp, payments } = booted
    const ctx = paymentsCtx()
    const s = await setup(booted)
    const invoice = await erp.documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-partial',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(10000n, 'UGX') }],
    })
    const payment = await payments.record(ctx, {
      partyId: s.partyId,
      direction: 'in',
      amount: Money.of(4000n, 'UGX'),
      occurredOn: '2026-06-16',
      idempotencyKey: 'pay-partial',
    })
    const partial = await payments.allocate(ctx, payment.id, [
      { documentId: invoice.id, amount: Money.of(4000n, 'UGX') },
    ])
    expect(partial.status).toBe('allocated')
    expect((await erp.documents.get(ctx, invoice.id)).status).toBe('partially_paid')
    expect(await balance(booted, s.receivableId)).toBe('6000')
    expect(await balance(booted, s.suspenseId)).toBe('0')

    const released = await payments.unallocate(ctx, payment.id, invoice.id)
    expect(released.status).toBe('recorded')
    expect(released.allocated.amount).toBe(0n)
    expect((await erp.documents.get(ctx, invoice.id)).status).toBe('posted')
    expect(await balance(booted, s.receivableId)).toBe('10000')
    expect(await balance(booted, s.suspenseId)).toBe('-4000')
    await expect(payments.unallocate(ctx, payment.id, invoice.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('outgoing payment settles a bill through suspense', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const { erp, payments } = booted
    const ctx = paymentsCtx()
    const s = await setup(booted)
    const bill = await erp.documents.createDraft(ctx, 'bill', {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'bill-pay-1',
      lines: [{ description: 'Rent', quantity: '1', unitPrice: Money.of(20000n, 'UGX') }],
    })
    await erp.documents.post(ctx, bill.id)
    expect(await balance(booted, s.payableId)).toBe('-20000')

    const payment = await payments.record(ctx, {
      partyId: s.partyId,
      direction: 'out',
      amount: Money.of(20000n, 'UGX'),
      occurredOn: '2026-06-17',
      idempotencyKey: 'pay-out-1',
    })
    // Dr suspense Cr bank at record; allocate Dr payable Cr suspense.
    expect(await balance(booted, s.bankId)).toBe('-20000')
    expect(await balance(booted, s.suspenseId)).toBe('20000')
    const allocated = await payments.allocate(ctx, payment.id, [
      { documentId: bill.id, amount: Money.of(20000n, 'UGX') },
    ])
    expect(allocated.status).toBe('allocated')
    expect(await balance(booted, s.payableId)).toBe('0')
    expect(await balance(booted, s.suspenseId)).toBe('0')
    expect((await erp.documents.get(ctx, bill.id)).status).toBe('paid')
  })

  it('rejects over-allocation, wrong party, wrong currency and draft targets', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const { erp, payments } = booted
    const ctx = paymentsCtx()
    const s = await setup(booted)
    const invoice = await erp.documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-guards',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(1000n, 'UGX') }],
    })
    const otherInvoice = await erp.documents.issueInvoice(ctx, {
      partyId: s.otherPartyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-other',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(1000n, 'UGX') }],
    })
    const draft = await erp.documents.createDraft(ctx, 'invoice', {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'draft-target',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(1000n, 'UGX') }],
    })
    const payment = await payments.record(ctx, {
      partyId: s.partyId,
      direction: 'in',
      amount: Money.of(1000n, 'UGX'),
      occurredOn: '2026-06-16',
      idempotencyKey: 'pay-guards',
    })
    await expect(
      payments.allocate(ctx, payment.id, [
        { documentId: invoice.id, amount: Money.of(1001n, 'UGX') },
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      payments.allocate(ctx, payment.id, [
        { documentId: otherInvoice.id, amount: Money.of(1000n, 'UGX') },
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      payments.allocate(ctx, payment.id, [
        { documentId: invoice.id, amount: Money.of(1000n, 'USD') },
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      payments.allocate(ctx, payment.id, [
        { documentId: draft.id, amount: Money.of(1000n, 'UGX') },
      ]),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    // Failed allocations moved nothing.
    expect((await payments.get(ctx, payment.id)).status).toBe('recorded')
    expect(await balance(booted, s.suspenseId)).toBe('-1000')
  })

  it('requires configured accounts and a positive amount', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const { erp, payments } = booted
    const ctx = paymentsCtx()
    const party = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'No Accounts',
      roles: ['customer'],
    })
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    await expect(
      payments.record(ctx, {
        partyId: party.id,
        direction: 'in',
        amount: Money.of(100n, 'UGX'),
        idempotencyKey: 'no-accounts',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      payments.record(ctx, {
        partyId: party.id,
        direction: 'in',
        amount: Money.of(0n, 'UGX'),
        idempotencyKey: 'zero-amount',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      payments.record(ctx, {
        partyId: 'missing',
        direction: 'in',
        amount: Money.of(100n, 'UGX'),
        idempotencyKey: 'missing-party',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('lists payments and allocations, and verify reports drift', async () => {
    const booted = await bootPayments()
    const { erp, payments, executor } = booted
    const ctx = paymentsCtx()
    const s = await setup(booted)
    const invoice = await erp.documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-verify',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(5000n, 'UGX') }],
    })
    const payment = await payments.record(ctx, {
      partyId: s.partyId,
      direction: 'in',
      amount: Money.of(8000n, 'UGX'),
      occurredOn: '2026-06-16',
      idempotencyKey: 'pay-verify',
    })
    await payments.allocate(ctx, payment.id, [
      { documentId: invoice.id, amount: Money.of(5000n, 'UGX') },
    ])
    const allocations = await payments.allocations(ctx, payment.id)
    expect(allocations).toHaveLength(1)
    expect(allocations[0]).toMatchObject({ documentId: invoice.id })
    expect(allocations[0]?.amount.amount).toBe(5000n)
    expect((await payments.list(ctx, { status: 'partially_allocated' })).map((p) => p.id)).toEqual([
      payment.id,
    ])
    expect(await payments.list(ctx, { partyId: s.otherPartyId })).toEqual([])
    expect(await payments.verify(ctx)).toMatchObject({
      valid: true,
      paymentsChecked: 1,
      documentsChecked: 1,
    })

    await executor.execute('update document set paid_minor = 1000 where id = ?', [invoice.id])
    await executor.execute('update payment set allocated_minor = 7000 where id = ?', [payment.id])
    const result = await payments.verify(ctx)
    expect(result.valid).toBe(false)
    expect(result.issues.map((issue) => issue.kind).sort()).toEqual([
      'allocation_mismatch',
      'document_paid_mismatch',
    ])
  })
})
