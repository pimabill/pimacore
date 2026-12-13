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
    await expect(documents.post(ctx, draft.id)).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
    })

    const request = await erp.approvals.findForEntity(ctx, 'document', draft.id)
    expect(request).toMatchObject({ status: 'pending', decideVia: 'documents.document.approve' })
    // The generic decide refuses: the document must be locked and moved with the decision.
    await expect(
      erp.approvals.decide(documentsCtx('u_checker'), request?.id ?? '', 'approve'),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      fix: expect.stringContaining('documents.document.approve'),
    })
    await expect(documents.approve(ctx, draft.id)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const approved = await documents.approve(documentsCtx('u_checker'), draft.id, 'checked')
    expect(approved.status).toBe('approved')
    expect((await documents.get(ctx, draft.id)).status).toBe('approved')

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
    const rejected = await documents.reject(documentsCtx('u_checker'), draft.id, 'wrong price')
    expect(rejected.status).toBe('draft')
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
    await booted.settle.applyAllocation(ctx, doc.id, Money.of(1000n, 'UGX'))
    await expect(documents.void(ctx, doc.id, 'mistake')).rejects.toMatchObject({ code: 'CONFLICT' })
    await booted.settle.applyAllocation(ctx, doc.id, Money.of(-1000n, 'UGX'))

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
    const applied = await booted.settle.applyAllocation(ctx, bill.id, Money.of(100n, 'UGX'))
    expect(applied.settlementAccountId).toBe(s.payableId)
    expect(applied.document.status).toBe('partially_paid')
    await expect(
      booted.settle.applyAllocation(ctx, bill.id, Money.of(100n, 'UGX'), 'someone-else'),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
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

  it('allocations drive posted → partially_paid → paid → posted, never past the total', async () => {
    const booted = await bootDocuments()
    const { documents, settle } = booted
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
    const apply = async (minor: bigint, currency = 'UGX') =>
      (await settle.applyAllocation(ctx, doc.id, Money.of(minor, currency))).document
    expect((await apply(4000n)).status).toBe('partially_paid')
    await expect(apply(6001n)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    const paid = await apply(6000n)
    expect(paid).toMatchObject({ status: 'paid' })
    expect(paid.outstanding.amount).toBe(0n)
    expect((await apply(-6000n)).status).toBe('partially_paid')
    expect((await apply(-4000n)).status).toBe('posted')
    await expect(apply(-1n)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(apply(1n, 'USD')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(await settle.paidAmounts(ctx, [doc.id])).toEqual({ [doc.id]: 0n })
  })

  it('keeps allocation internal: not on the service, refused when called directly', async () => {
    const booted = await bootDocuments()
    const ctx = documentsCtx()
    expect('applyAllocation' in booted.documents).toBe(false)
    const described = booted.erp
      .describe()
      .operations.find((op) => op.name === 'documents.allocation.apply')
    expect(described).toMatchObject({ internal: true })
    await expect(
      booted.erp.execute('documents.allocation.apply', ctx, {
        documentId: 'x',
        delta: { amount: '1', currency: 'UGX' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(booted.erp.execute('documents.nope', ctx, {})).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(await booted.erp.execute('documents.tax_code.list', ctx, {})).toEqual([])
  })

  it('posting enforces the approval rule; issue submits instead of posting', async () => {
    const booted = await bootDocuments()
    const { erp, documents } = booted
    const maker = documentsCtx('u_maker')
    const s = await setup(booted)
    await erp.approvals.createRule(maker, {
      entityType: 'document',
      threshold: Money.of(50000n, 'UGX'),
      approverCount: 1,
      roles: [],
    })
    const line = (minor: bigint) => [
      { description: 'Work', quantity: '1', unitPrice: Money.of(minor, 'UGX') },
    ]
    const base = { partyId: s.partyId, currency: 'UGX', occurredOn: '2026-06-15' }

    const small = await documents.createDraft(maker, 'invoice', {
      ...base,
      idempotencyKey: 'small',
      lines: line(1000n),
    })
    expect((await documents.post(maker, small.id)).status).toBe('posted')

    const big = await documents.createDraft(maker, 'invoice', {
      ...base,
      idempotencyKey: 'big',
      lines: line(50000n),
    })
    await expect(documents.post(maker, big.id)).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
    expect((await documents.get(maker, big.id)).status).toBe('draft')

    const issued = await documents.issueInvoice(maker, {
      ...base,
      idempotencyKey: 'big-issue',
      lines: line(90000n),
    })
    expect(issued.status).toBe('pending_approval')
    expect(issued.journalId).toBeNull()
    await documents.approve(documentsCtx('u_checker'), issued.id)
    expect((await documents.post(maker, issued.id)).status).toBe('posted')

    const below = await documents.createDraft(maker, 'invoice', {
      ...base,
      idempotencyKey: 'below',
      lines: line(10n),
    })
    expect((await documents.submitForApproval(maker, below.id)).status).toBe('approved')
  })

  it('void cancels a pending approval request', async () => {
    const booted = await bootDocuments()
    const { erp, documents } = booted
    const ctx = documentsCtx('u_maker')
    const s = await setup(booted)
    const draft = await documents.createDraft(ctx, 'invoice', {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'void-pending',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(100n, 'UGX') }],
    })
    await documents.submitForApproval(ctx, draft.id)
    expect((await documents.void(ctx, draft.id, 'not needed')).status).toBe('void')
    expect(await erp.approvals.findForEntity(ctx, 'document', draft.id)).toMatchObject({
      status: 'cancelled',
    })
    await expect(documents.approve(documentsCtx('u_checker'), draft.id)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  })

  it('stores metadata with the document and covers it with the idempotency key', async () => {
    const booted = await bootDocuments()
    const { documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const input = {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'meta-1',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(100n, 'UGX') }],
      metadata: { orderRef: 'PO-7', tags: ['a', 'b'] },
    }
    const draft = await documents.createDraft(ctx, 'invoice', input)
    expect(draft.metadata).toEqual({ orderRef: 'PO-7', tags: ['a', 'b'] })
    expect((await documents.get(ctx, draft.id)).metadata).toEqual(input.metadata)
    const replay = await documents.createDraft(ctx, 'invoice', {
      ...input,
      metadata: { tags: ['a', 'b'], orderRef: 'PO-7' },
    })
    expect(replay.id).toBe(draft.id)
    await expect(
      documents.createDraft(ctx, 'invoice', {
        ...input,
        metadata: { orderRef: 'PO-8', tags: ['a', 'b'] },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
  })

  it('numbers gapless series when posting, so unposted drafts leave no gaps', async () => {
    const booted = await bootDocuments({ gaplessSeries: ['INV'] })
    const { documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const make = (key: string) =>
      documents.createDraft(ctx, 'invoice', {
        partyId: s.partyId,
        currency: 'UGX',
        occurredOn: '2026-06-15',
        idempotencyKey: key,
        lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(100n, 'UGX') }],
      })
    const abandoned = await make('g-1')
    const kept = await make('g-2')
    expect(abandoned.number).toBeNull()
    await documents.void(ctx, abandoned.id, 'abandoned')
    expect((await documents.post(ctx, kept.id)).number).toBe('000001')
    const quote = await documents.createDraft(ctx, 'quote', {
      partyId: s.partyId,
      currency: 'UGX',
      idempotencyKey: 'q-1',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(100n, 'UGX') }],
    })
    expect(quote.number).toBe('000001')
  })

  it('verify passes on consistent documents and reports tampering', async () => {
    const booted = await bootDocuments()
    const { documents, executor } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const doc = await documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'verify-1',
      lines: [
        { description: 'Work', quantity: '2', unitPrice: Money.of(500n, 'UGX'), taxCode: 'VAT18' },
      ],
    })
    expect(await documents.verify(ctx)).toMatchObject({
      valid: true,
      documentsChecked: 1,
      issues: [],
    })
    await executor.execute('update document set paid_minor = 5, total_minor = 9 where id = ?', [
      doc.id,
    ])
    const result = await documents.verify(ctx)
    expect(result.valid).toBe(false)
    expect(result.issues.map((issue) => issue.kind).sort()).toEqual([
      'status_mismatch',
      'totals_mismatch',
    ])
  })

  it('refuses status changes the state machine does not allow', async () => {
    const booted = await bootDocuments()
    const { documents } = booted
    const ctx = documentsCtx()
    const s = await setup(booted)
    const doc = await documents.issueInvoice(ctx, {
      partyId: s.partyId,
      currency: 'UGX',
      occurredOn: '2026-06-15',
      idempotencyKey: 'sm-1',
      lines: [{ description: 'Work', quantity: '1', unitPrice: Money.of(100n, 'UGX') }],
    })
    await expect(documents.submitForApproval(ctx, doc.id)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await expect(documents.approve(documentsCtx('u_checker'), doc.id)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await documents.void(ctx, doc.id, 'error')
    await expect(documents.post(ctx, doc.id)).rejects.toMatchObject({ code: 'CONFLICT' })
  })
})
