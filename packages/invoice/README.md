# @pimacore/invoice

An invoice builder with live totals that match the server exactly, and a renderer from stored documents to themeable HTML for print, PDF or email.

## Install

```bash
pnpm add @pimacore/invoice @pimacore/core
```

It works in the browser and on the server. It depends only on `@pimacore/core` and `@pimacore/ui-core`, and the example uses `Money` from core.

## Quick start

```ts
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
```

## What it does

- **Builder**: a draft is plain data, and `invoiceDraftReducer` handles every edit (`set`, `addLine`, `addItem`, `updateLine`, `removeLine`, `moveLine`, `reset`). It works with React's `useReducer`, any store, or a variable.
- **Live totals**: `computeInvoice` uses the server's arithmetic: quantity times price rounded half-up to minor units, then tax at the code's rate rounded half-up, line by line. Every problem comes back in `issues` with the path of the field.
- **Locale-aware input**: quantities and prices are read in the draft's locale, so a German form takes `1,5` and `1.234,50`.
- **Saving**: `draftToRequest` builds the request for `documents.document.create`. `draftFromDocument` starts a draft from a stored document, for duplicates and credit notes.
- **Rendering**: `invoiceView` formats a document once, and `renderInvoice` returns a print-ready HTML page or an embeddable fragment. Built-in templates are `classic` and `modern`.
- **Themes and templates**: `themes.classic`, `themes.modern` and `themes.mono`, `defineTheme` for a tenant's colours and fonts, and `compileTemplate` for templates that tenants edit as text, which cannot run code or load resources.
- **Labels and languages**: every printed word comes from `labels`, and dates, numbers and money follow the locale.

## Works with

Renders what `documents` returns, and its builder feeds `documents.document.create` through `@pimacore/client`. The shadcn invoice builder and preview components are built on it.

## Links

- [Invoice builder and templates guide](https://core.pimabill.com/guides/invoices/)
- [API reference](https://core.pimabill.com/reference/api/invoice/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/invoice)
- Licence: Apache-2.0
