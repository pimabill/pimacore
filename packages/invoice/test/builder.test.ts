import { ErpError, isErpError, Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import {
  computeInvoice,
  createInvoiceDraft,
  draftDocument,
  draftFromDocument,
  draftToRequest,
  invoiceDraftReducer,
  invoiceView,
  renderInvoice,
} from '../src/index'

const taxCodes = [{ code: 'VAT18', name: 'VAT', rateBps: 1800 }]

describe('invoice draft', () => {
  it('adds, edits, moves and removes lines with stable keys', () => {
    expect(
      computeInvoice(
        invoiceDraftReducer(createInvoiceDraft({ currency: 'USD', lines: 0 }), {
          type: 'addLine',
          line: { description: 'x', quantity: '0.00', unitPrice: '1' },
        }),
      ).issues.map((issue) => issue.path),
    ).toContain('lines.line-1.quantity')
    let draft = createInvoiceDraft({ currency: 'ugx', lines: 2, occurredOn: '2026-01-10' })
    expect(draft.currency).toBe('UGX')
    expect(draft.lines.map((line) => line.key)).toEqual(['line-1', 'line-2'])
    draft = invoiceDraftReducer(draft, {
      type: 'updateLine',
      key: 'line-2',
      patch: { description: 'Second' },
    })
    draft = invoiceDraftReducer(draft, { type: 'moveLine', key: 'line-2', to: 0 })
    expect(draft.lines.map((line) => line.description)).toEqual(['Second', ''])
    draft = invoiceDraftReducer(draft, { type: 'removeLine', key: 'line-1' })
    draft = invoiceDraftReducer(draft, { type: 'addLine' })
    expect(draft.lines.map((line) => line.key)).toEqual(['line-2', 'line-3'])
    const before = draft
    invoiceDraftReducer(draft, { type: 'set', patch: { notes: 'x' } })
    expect(draft).toBe(before)
  })

  it('does not carry a price across currencies', () => {
    const draft = invoiceDraftReducer(createInvoiceDraft({ currency: 'UGX', lines: 0 }), {
      type: 'addItem',
      item: { id: 'i', name: 'Widget', unitPrice: Money.of(500n, 'USD'), taxCode: null },
    })
    expect(draft.lines[0]).toMatchObject({ description: 'Widget', unitPrice: '', itemId: 'i' })
  })

  it('points every issue at the field to fix', () => {
    let draft = createInvoiceDraft({
      currency: 'UGX',
      occurredOn: '2026-02-10',
      dueOn: '2026-02-01',
      lines: 0,
      locale: 'en-UG',
    })
    expect(computeInvoice(draft).issues.map((issue) => issue.path)).toEqual([
      'partyId',
      'dueOn',
      'lines',
    ])
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: ' ', quantity: '-2', unitPrice: '10.5', taxCode: 'NOPE' },
    })
    const totals = computeInvoice(draft, { taxCodes })
    expect(
      totals.issues
        .filter((issue) => issue.path.startsWith('lines.'))
        .map((issue) => [issue.path, issue.code]),
    ).toEqual([
      ['lines.line-1.description', 'required'],
      ['lines.line-1.quantity', 'invalid'],
      ['lines.line-1.unitPrice', 'precision'],
      ['lines.line-1.taxCode', 'unknown_tax_code'],
    ])
    expect(totals.valid).toBe(false)
    expect(totals.total.isZero()).toBe(true)

    const error = (() => {
      try {
        draftToRequest(draft, { idempotencyKey: 'k', taxCodes })
      } catch (caught) {
        return caught
      }
    })()
    expect(isErpError(error)).toBe(true)
    expect((error as ErpError).code).toBe('INVALID_INPUT')
    expect((error as ErpError).details?.issues).toHaveLength(totals.issues.length)
  })

  it('totals by tax code, and keeps the totals while a line is half typed', () => {
    let draft = createInvoiceDraft({ currency: 'USD', partyId: 'p1', lines: 0, locale: 'en-US' })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'A', quantity: '3', unitPrice: '19.99', taxCode: 'VAT18' },
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'B', quantity: '0.5', unitPrice: '1,000', taxCode: null },
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'C', quantity: '2', unitPrice: '12.', taxCode: 'VAT18' },
    })
    const totals = computeInvoice(draft, { taxCodes })
    expect(
      [totals.subtotal, totals.tax, totals.total].map((money) => money.toDecimalString()),
    ).toEqual(['583.97', '15.11', '599.08'])
    expect(totals.taxes).toEqual([
      {
        code: 'VAT18',
        name: 'VAT',
        rateBps: 1800,
        base: Money.of(8397n, 'USD'),
        tax: Money.of(1511n, 'USD'),
      },
    ])
    const half = invoiceDraftReducer(draft, {
      type: 'updateLine',
      key: 'line-3',
      patch: { unitPrice: '1x' },
    })
    const partial = computeInvoice(half, { taxCodes })
    expect(partial.lines[2]?.amount).toBeNull()
    expect(partial.subtotal.toDecimalString()).toBe('559.97')
    expect(partial.valid).toBe(false)
  })

  it('builds the request with metadata only for what was filled in', () => {
    let draft = createInvoiceDraft({
      currency: 'USD',
      partyId: 'p1',
      lines: 0,
      occurredOn: '2026-03-01',
      locale: 'en-US',
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: ' Work ', quantity: '02.50', unitPrice: '$1,200.00' },
    })
    draft = invoiceDraftReducer(draft, {
      type: 'set',
      patch: { notes: '  Thanks  ', metadata: { project: 'apollo' } },
    })
    expect(draftToRequest(draft, { idempotencyKey: 'once' })).toEqual({
      type: 'invoice',
      partyId: 'p1',
      currency: 'USD',
      occurredOn: '2026-03-01',
      idempotencyKey: 'once',
      lines: [
        {
          description: 'Work',
          itemId: null,
          quantity: '2.5',
          unitPrice: Money.of(120000n, 'USD'),
          taxCode: null,
        },
      ],
      metadata: { project: 'apollo', notes: 'Thanks' },
    })
    expect(ErpError).toBeDefined()
  })

  it('carries a line account to the request and back from a document', () => {
    let draft = createInvoiceDraft({
      currency: 'USD',
      partyId: 'p1',
      lines: 0,
      locale: 'en-US',
      occurredOn: '2026-03-01',
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'Seats', unitPrice: '10', accountId: 'acc_training' },
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'Work', unitPrice: '20' },
    })
    const request = draftToRequest(draft, { idempotencyKey: 'k' })
    expect(request.lines[0]).toMatchObject({ description: 'Seats', accountId: 'acc_training' })
    expect(request.lines[1]).not.toHaveProperty('accountId')
    const copy = draftFromDocument({ ...request, lines: request.lines })
    expect(copy.lines.map((line) => line.accountId ?? null)).toEqual(['acc_training', null])
  })

  it('carries a bill line’s lot and expiry into the request, and leaves them out when empty', () => {
    let draft = createInvoiceDraft({
      type: 'bill',
      currency: 'USD',
      partyId: 'p1',
      lines: 0,
      locale: 'en-US',
      occurredOn: '2026-03-01',
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'Amoxicillin', unitPrice: '10', lot: ' AX-1 ', expiresOn: '2027-03-31' },
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'Gauze', unitPrice: '2', lot: 'G-1', expiresOn: '' },
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'Work', unitPrice: '20', lot: '  ' },
    })
    const request = draftToRequest(draft, { idempotencyKey: 'k' })
    expect(request.lines[0]).toMatchObject({ lot: 'AX-1', expiresOn: '2027-03-31' })
    expect(request.lines[1]).toMatchObject({ lot: 'G-1' })
    expect(request.lines[1]).not.toHaveProperty('expiresOn')
    expect(request.lines[2]).not.toHaveProperty('lot')
    expect(request.lines[2]).not.toHaveProperty('expiresOn')
  })

  it('previews a draft as a document, leaving out lines not yet readable', () => {
    let draft = createInvoiceDraft({
      currency: 'USD',
      partyId: 'p1',
      lines: 0,
      locale: 'en-US',
      occurredOn: '2026-04-01',
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'Ready', quantity: '2', unitPrice: '10', taxCode: 'VAT18' },
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: { description: 'Half typed', quantity: '2', unitPrice: '1x' },
    })
    draft = invoiceDraftReducer(draft, { type: 'set', patch: { notes: 'Preview me' } })
    const document = draftDocument(draft, computeInvoice(draft, { taxCodes }), { series: 'INV' })
    expect(document).toMatchObject({
      status: 'draft',
      number: null,
      metadata: { notes: 'Preview me' },
    })
    expect(document.lines.map((line) => line.description)).toEqual(['Ready'])
    expect(document.total.toDecimalString()).toBe('23.60')
    const page = renderInvoice(
      invoiceView(document, {
        seller: { name: 'S' },
        buyer: { name: 'B' },
        locale: 'en-US',
        taxCodes,
      }),
    )
    expect(page).toContain('Preview me')
    expect(page).toContain('pc-stamp-draft')
  })
})
