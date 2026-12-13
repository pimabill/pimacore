import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { type BootedDocuments, bootDocuments, documentsCtx } from './boot'

interface Setup {
  readonly partyId: string
  readonly receivableId: string
  readonly revenueId: string
  readonly taxId: string
  readonly expenseId: string
  readonly taxInputId: string
  readonly payableId: string
  readonly cashId: string
}

async function setup(booted: BootedDocuments, currency = 'UGX'): Promise<Setup> {
  const { erp } = booted
  const ctx = documentsCtx()
  const party = await erp.parties.create(ctx, {
    kind: 'organisation',
    displayName: 'Buyer Ltd',
    roles: ['customer', 'supplier'],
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
  const expense = await erp.ledger.createAccount(ctx, {
    code: '5000',
    name: 'Expenses',
    type: 'expense',
    normalBalance: 'debit',
    currency,
  })
  const taxInput = await erp.ledger.createAccount(ctx, {
    code: '1300',
    name: 'VAT input',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  const payable = await erp.ledger.createAccount(ctx, {
    code: '2100',
    name: 'Payables',
    type: 'liability',
    normalBalance: 'credit',
    currency,
  })
  const cash = await erp.ledger.createAccount(ctx, {
    code: '1000',
    name: 'Cash',
    type: 'asset',
    normalBalance: 'debit',
    currency,
  })
  await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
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
      { role: 'tax_input', accountId: taxInput.id, direction: 'debit' },
      { role: 'payable', accountId: payable.id, direction: 'credit' },
    ],
  })
  await erp.documents.createPostingRule(ctx, {
    documentType: 'receipt',
    legs: [
      { role: 'cash', accountId: cash.id, direction: 'debit' },
      { role: 'receivable', accountId: receivable.id, direction: 'credit' },
    ],
  })
  return {
    partyId: party.id,
    receivableId: receivable.id,
    revenueId: revenue.id,
    taxId: tax.id,
    expenseId: expense.id,
    taxInputId: taxInput.id,
    payableId: payable.id,
    cashId: cash.id,
  }
}

describe('documents service', () => {
  it('issueInvoice computes tax, posts a balanced rule journal, and is idempotent', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { erp, documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)

    const doc = await documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-1',
      lines: [
        {
          description: 'Consulting',
          quantity: '1',
          unitPrice: Money.fromDecimal('100000', 'UGX'),
          taxCode: 'VAT18',
        },
      ],
    })
    expect(doc.status).toBe('posted')
    expect(doc.series).toBe('INV')
    expect(doc.number).toBe('000001')
    expect(doc.subtotal.amount).toBe(100000n)
    expect(doc.tax.amount).toBe(18000n)
    expect(doc.total.amount).toBe(118000n)
    expect(doc.journalId).not.toBeNull()

    const receivable = await erp.ledger.balanceAsOf(ctx, s.receivableId, '2026-12-31', 'UGX')
    const revenue = await erp.ledger.balanceAsOf(ctx, s.revenueId, '2026-12-31', 'UGX')
    const tax = await erp.ledger.balanceAsOf(ctx, s.taxId, '2026-12-31', 'UGX')
    expect(receivable.amount).toBe('118000')
    expect(revenue.amount).toBe('-100000')
    expect(tax.amount).toBe('-18000')

    const replay = await documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-1',
      lines: [
        {
          description: 'Consulting',
          quantity: '1',
          unitPrice: Money.fromDecimal('100000', 'UGX'),
          taxCode: 'VAT18',
        },
      ],
    })
    expect(replay.id).toBe(doc.id)
    await expect(
      documents.issueInvoice(ctx, {
        partyId: s.partyId,
        currency: 'UGX',
        occurredOn: '2026-06-15',
        idempotencyKey: 'inv-1',
        lines: [
          {
            description: 'Different',
            quantity: '1',
            unitPrice: Money.fromDecimal('1', 'UGX'),
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
  })

  it('draft → submit → approve → post, and blocks posting while pending', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { erp, documents } = booted
    const ctx = documentsCtx('u_maker')
    const s = await setup(booted)

    const draft = await documents.createDraft(ctx, 'invoice', {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'draft-1',
      lines: [
        {
          description: 'Work',
          quantity: '2',
          unitPrice: Money.fromDecimal('5000', 'UGX'),
        },
      ],
    })
    expect(draft.status).toBe('draft')
    expect(draft.total.amount).toBe(10000n)

    const submitted = await documents.submitForApproval(ctx, draft.id)
    expect(submitted.status).toBe('pending_approval')
    await expect(documents.post(ctx, draft.id)).rejects.toMatchObject({ code: 'CONFLICT' })

    const request = await erp.approvals.findForEntity(ctx, 'document', draft.id)
    expect(request?.status).toBe('pending')
    await erp.approvals.decide(documentsCtx('u_checker'), request?.id ?? '', 'approve')
    const synced = await documents.get(ctx, draft.id)
    expect(synced.status).toBe('approved')

    const posted = await documents.post(ctx, draft.id)
    expect(posted.status).toBe('posted')
    await expect(documents.post(ctx, draft.id)).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('resubmits after rejection', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { erp, documents } = booted
    const ctx = documentsCtx('u_maker')
    const s = await setup(booted)
    const draft = await documents.createDraft(ctx, 'invoice', {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'draft-rej',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(100n, 'UGX') }],
    })
    await documents.submitForApproval(ctx, draft.id)
    const request = await erp.approvals.findForEntity(ctx, 'document', draft.id)
    await erp.approvals.decide(documentsCtx('u_checker'), request?.id ?? '', 'reject')
    const resubmitted = await documents.submitForApproval(ctx, draft.id)
    expect(resubmitted.status).toBe('pending_approval')
    const latest = await erp.approvals.findForEntity(ctx, 'document', draft.id)
    expect(latest?.id).not.toBe(request?.id)
  })

  it('void reverses the journal exactly once and refuses allocated documents', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { erp, documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const doc = await documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-void',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(7000n, 'UGX') }],
    })
    await documents.applyAllocation(ctx, doc.id, Money.of(1000n, 'UGX'))
    await expect(documents.void(ctx, doc.id, 'mistake')).rejects.toMatchObject({ code: 'CONFLICT' })
    await documents.applyAllocation(ctx, doc.id, Money.of(-1000n, 'UGX'))

    const voided = await documents.void(ctx, doc.id, 'issued in error')
    expect(voided.status).toBe('void')
    const receivable = await erp.ledger.balanceAsOf(ctx, s.receivableId, '2026-12-31', 'UGX')
    expect(receivable.amount).toBe('0')
    await expect(documents.void(ctx, doc.id, 'again')).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('bill posting splits expense, input tax and payable', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { erp, documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const bill = await documents.createDraft(ctx, 'bill', {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'bill-1',
      lines: [
        {
          description: 'Rent',
          quantity: '1',
          unitPrice: Money.fromDecimal('50000', 'UGX'),
          taxCode: 'VAT18',
        },
      ],
    })
    const posted = await documents.post(ctx, bill.id)
    expect(posted.status).toBe('posted')
    expect((await erp.ledger.balanceAsOf(ctx, s.expenseId, '2026-12-31', 'UGX')).amount).toBe(
      '50000',
    )
    expect((await erp.ledger.balanceAsOf(ctx, s.taxInputId, '2026-12-31', 'UGX')).amount).toBe(
      '9000',
    )
    expect((await erp.ledger.balanceAsOf(ctx, s.payableId, '2026-12-31', 'UGX')).amount).toBe(
      '-59000',
    )
    expect(await documents.allocationAccount(ctx, bill.id)).toBe(s.payableId)
    expect(await documents.allocationAccount(ctx, bill.id)).toBe(s.payableId)
  })

  it('validates party, tax code, items, quantities and currencies', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { erp, documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const base = { partyId: s.partyId, currency: 'UGX', occurredOn: '2026-06-15' }
    await expect(
      documents.createDraft(ctx, 'invoice', {
        ...base,
        partyId: 'missing',
        idempotencyKey: 'bad-party',
        lines: [{ description: 'X', quantity: '1', unitPrice: Money.of(1n, 'UGX') }],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      documents.createDraft(ctx, 'invoice', {
        ...base,
        idempotencyKey: 'bad-tax',
        lines: [
          { description: 'X', quantity: '1', unitPrice: Money.of(100n, 'UGX'), taxCode: 'NOPE' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      documents.createDraft(ctx, 'invoice', {
        ...base,
        idempotencyKey: 'bad-qty',
        lines: [{ description: 'X', quantity: '0', unitPrice: Money.of(100n, 'UGX') }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      documents.createDraft(ctx, 'invoice', {
        ...base,
        idempotencyKey: 'bad-cur',
        lines: [{ description: 'X', quantity: '1', unitPrice: Money.of(100n, 'USD') }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      documents.createDraft(ctx, 'invoice', {
        ...base,
        idempotencyKey: 'bad-item',
        lines: [
          { description: 'X', itemId: 'missing', quantity: '1', unitPrice: Money.of(100n, 'UGX') },
        ],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    const item = await erp.catalog.create(ctx, {
      code: 'SVC',
      name: 'Service',
      unit: 'ea',
      unitPrice: Money.of(2500n, 'UGX'),
      taxCode: 'VAT18',
      active: true,
    })
    const withItem = await documents.createDraft(ctx, 'quote', {
      ...base,
      idempotencyKey: 'with-item',
      lines: [
        { description: 'Svc', itemId: item.id, quantity: '2.5', unitPrice: Money.of(1000n, 'UGX') },
      ],
    })
    expect(withItem.lines[0]?.amount.amount).toBe(2500n)
    expect(withItem.lines[0]?.taxCode).toBe('VAT18')
    expect(withItem.tax.amount).toBe(450n)
    await expect(documents.post(ctx, withItem.id)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('refuses to post without a configured posting rule', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { erp, documents } = booted
    const ctx = documentsCtx()
    const party = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'Solo',
      roles: ['customer'],
    })
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    const draft = await documents.createDraft(ctx, 'credit_note', {
      partyId: party.id,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'cn-1',
      lines: [{ description: 'X', quantity: '1', unitPrice: Money.of(100n, 'UGX') }],
    })
    await expect(documents.post(ctx, draft.id)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('applyAllocation drives posted → partially_paid → paid → posted', async () => {
    const booted = await bootDocuments()
    expect(booted).not.toBeNull()
    const { documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const doc = await documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'inv-alloc',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(10000n, 'UGX') }],
    })
    expect(doc.status).toBe('posted')
    expect((await documents.applyAllocation(ctx, doc.id, Money.of(4000n, 'UGX'))).status).toBe(
      'partially_paid',
    )
    expect((await documents.applyAllocation(ctx, doc.id, Money.of(6000n, 'UGX'))).status).toBe(
      'paid',
    )
    expect((await documents.applyAllocation(ctx, doc.id, Money.of(-6000n, 'UGX'))).status).toBe(
      'partially_paid',
    )
    expect((await documents.applyAllocation(ctx, doc.id, Money.of(-4000n, 'UGX'))).status).toBe(
      'posted',
    )
    await expect(
      documents.applyAllocation(ctx, doc.id, Money.of(-1n, 'UGX')),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(documents.applyAllocation(ctx, doc.id, Money.of(1n, 'USD'))).rejects.toMatchObject(
      { code: 'INVALID_INPUT' },
    )
  })
})
