// snippet:start
import { Money } from '@pimacore/core'
import {
  computeInvoice,
  createInvoiceDraft,
  invoiceDraftReducer,
  invoiceView,
  modern,
  renderInvoice,
} from '@pimacore/invoice'
import { expect, it } from 'vitest'

// The form's state is plain data. Every edit goes through the reducer.
let draft = createInvoiceDraft({
  currency: 'UGX',
  partyId: 'party-1',
  occurredOn: '2026-06-15',
  lines: 0,
})
draft = invoiceDraftReducer(draft, {
  type: 'addLine',
  line: { description: 'Consulting', quantity: '2', unitPrice: '50000', taxCode: 'VAT18' },
})

// Totals use the server's own arithmetic, so the form shows what will post.
const taxCodes = [{ code: 'VAT18', name: 'VAT 18%', rateBps: 1800 }]
const totals = computeInvoice(draft, { taxCodes })

// Render a stored document to a themeable, print-ready HTML page.
const view = invoiceView(
  {
    type: 'invoice',
    series: 'INV',
    number: '000042',
    currency: 'UGX',
    status: 'posted',
    occurredOn: '2026-06-15',
    dueOn: '2026-07-15',
    subtotal: totals.subtotal,
    tax: totals.tax,
    total: totals.total,
    paid: Money.zero('UGX'),
    outstanding: totals.total,
    metadata: {},
    lines: [
      {
        description: 'Consulting',
        quantity: '2',
        unitPrice: Money.of(50_000n, 'UGX'),
        amount: Money.of(100_000n, 'UGX'),
        tax: Money.of(18_000n, 'UGX'),
        taxCode: 'VAT18',
      },
    ],
  },
  {
    seller: { name: 'Pima Studio Ltd' },
    buyer: { name: 'Gate Customer Ltd' },
    locale: 'en-UG',
    taxCodes,
  },
)
const page = renderInvoice(view, { template: modern })
// snippet:end

it('totals match the arithmetic and the page prints the number', () => {
  expect(totals.total).toEqual(Money.of(118_000n, 'UGX'))
  expect(totals.issues).toEqual([])
  expect(page).toContain('000042')
  expect(page).toContain('Gate Customer Ltd')
})
