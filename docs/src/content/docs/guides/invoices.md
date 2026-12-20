---
title: Invoice builder and templates
description: Build invoices with live totals that match the server exactly, and render any document to themeable HTML for print, PDF or email.
---

`@pimacore/invoice` has two halves that work in the browser and on the server alike:

- **A builder** for invoice forms: the draft as plain data, a reducer for every edit, and live totals computed with the server's own arithmetic.
- **A renderer** that turns any stored document (invoice, bill, credit note, receipt, quote, order) into HTML, from a built-in template or your own, styled by a theme.

```bash
pnpm add @pimacore/invoice
```

## The builder

A draft holds what the person typed, so half-finished fields never break the form. Change it with `invoiceDraftReducer`, which works with React's `useReducer`, any store, or a plain variable.

```ts
import {
  computeInvoice,
  createInvoiceDraft,
  draftToRequest,
  invoiceDraftReducer,
} from '@pimacore/invoice'

let draft = createInvoiceDraft({ currency: 'UGX', locale: 'en-UG', partyId: customer.id })

draft = invoiceDraftReducer(draft, { type: 'addItem', item: catalogItem, quantity: '2' })
draft = invoiceDraftReducer(draft, {
  type: 'updateLine',
  key: draft.lines[0].key,
  patch: { unitPrice: '75,000' },
})
draft = invoiceDraftReducer(draft, { type: 'set', patch: { dueOn: '2026-07-15', notes: 'Thank you' } })
```

| Action | Does |
| --- | --- |
| `set` | Change any field: party, dates, currency, series, reference, notes, terms, metadata |
| `addLine` | Append a line, optionally filled in |
| `addItem` | Append a catalog item with its name, price and tax code |
| `updateLine` | Change fields of one line |
| `removeLine`, `moveLine` | Remove or reorder a line |
| `reset` | Replace the draft |

### Live totals

```ts
const taxCodes = await erp.run('documents.tax_code.list')
const totals = computeInvoice(draft, { taxCodes })

totals.subtotal, totals.tax, totals.total   // Money
totals.taxes                                 // per tax code: name, rate, base, tax
totals.lines                                 // per line: amount, tax, total (null while unreadable)
totals.issues                                // what to fix, with a path such as lines.line-2.unitPrice
```

Totals use the same rules as the server: quantity times price rounded half-up to minor units, then tax at the code's rate rounded half-up, line by line. What the form shows is what the document posts with.

Quantities and prices are read in the draft's `locale`, so a German form takes `1,5` and `1.234,50`. Every problem comes back in `issues` with a `path` to the field and a message to show beside it.

### Saving

```ts
const document = await erp.run(
  'documents.document.create',
  draftToRequest(draft, { taxCodes, idempotencyKey }),
)
```

Create the `idempotencyKey` when the form opens, so a double submit cannot create two documents. `draftToRequest` throws `INVALID_INPUT` with the issues in `details.issues` if the draft is not ready. Reference, notes and terms are stored in the document's `metadata`, where the renderer finds them.

`draftFromDocument(document, { type: 'credit_note' })` starts a new draft from an existing document: for "duplicate", "invoice again", or a credit note against an invoice.

To edit a saved draft, load it with `draftFromDocument`, then send the lines from `draftToRequest` to `documents.document.update`. A line's `accountId` travels both ways, for lines that post to their own account (see [Documents](../documents/#post-a-line-to-its-own-account)). A bill line's `lot` and `expiresOn` go into the request when set (see [Documents](../documents/#receive-stock-into-a-lot-from-a-bill)).

## Rendering

```ts
import { invoiceView, partyBlock, renderInvoice, modern, themes, defineTheme } from '@pimacore/invoice'

const view = invoiceView(document, {
  seller: { name: 'Pima Studio Ltd', address: ['Plot 14, Kampala Road', 'Kampala'], taxId: '1000123456' },
  buyer: partyBlock(customer, addresses, contacts),
  logoUrl: 'https://cdn.example.com/logo.png',
  locale: 'en-UG',
  taxCodes,
  paymentInstructions: ['Stanbic Bank · Account 9030012345678', 'MTN MoMo · 0772 000 000'],
})

const page = renderInvoice(view, {
  template: modern,
  theme: defineTheme({ accent: '#7c3aed' }, themes.modern),
})
```

`invoiceView` formats everything once (money, dates, quantities, tax rates, labels), so templates hold no logic. `renderInvoice` returns a complete HTML page, sized for print with `@page`. Pass `output: 'fragment'` for a `<style>` and a `<div>` to place inside your own page, with every rule scoped to `.pc-invoice`.

**PDF**: print the page from the browser, or render it with a headless browser on the server, for example Playwright's `page.setContent(html)` then `page.pdf()`.

**Email**: send the page as the HTML body or as an attachment.

### Themes

Three built-in themes: `themes.classic`, `themes.modern` and `themes.mono`. `defineTheme(overrides, base)` sets a tenant's colours and fonts:

| Key | For |
| --- | --- |
| `accent`, `accentText` | Title, rules, total; text on the accent |
| `text`, `muted`, `border`, `background`, `surface` | Body colours |
| `fontFamily`, `headingFontFamily`, `fontSize` | Type |
| `radius`, `logoHeight` | Shapes |
| `pageSize`, `pageMargin` | `A4`, `A5`, `Letter` or `Legal`, and the print margin |

Values must be plain CSS values (colours, lengths, font lists). Anything else is refused with `INVALID_INPUT`, so themes stored per tenant are safe to render.

### Templates

Two built-in layouts: `classic` and `modern`. For your own, choose one of two forms.

**In code**, with the `html` tag, which escapes every value:

```ts
import { html, type InvoiceTemplate } from '@pimacore/invoice'

const receipt: InvoiceTemplate = {
  name: 'receipt',
  css: '.pc-invoice h1 { color: var(--pc-accent) }',
  body: (view) => html`
    <h1>${view.title} ${view.number}</h1>
    <p>${view.buyer.name}</p>
    ${view.lines.map((line) => html`<p>${line.description}: ${line.amount}</p>`)}
    <p><strong>${view.labels.total}: ${view.total}</strong></p>`,
}
```

**As text**, for templates you store and let tenants edit:

```ts
import { compileTemplate } from '@pimacore/invoice'

const template = compileTemplate(tenant.invoiceTemplate, { css: tenant.invoiceCss })
```

```html
<h1>{{title}} {{number}}</h1>
<p>{{buyer.name}}</p>
{{#each lines}}
  <p>{{@number}}. {{description}} × {{quantity}}: {{amount}}</p>
{{/each}}
{{#if hasPayments}}<p>{{labels.balanceDue}}: {{balanceDue}}</p>{{else}}<p>{{labels.total}}: {{total}}</p>{{/if}}
{{#unless notes}}<p>Thank you!</p>{{/unless}}
```

Values print escaped, and nothing can run code, print raw markup, reach outside the view, or load resources from CSS, so a tenant's template cannot attack the people who open its documents. Mistakes such as an unclosed block are refused when compiling, with the position and how to fix it.

The paths are the fields of `InvoiceView`, among them `title`, `number`, `statusLabel`, `date`, `due`, `reference`, `seller.*`, `buyer.*`, `lines` (each with `description`, `quantity`, `unitPrice`, `amount`, `tax`, `taxRate`), `taxes`, `subtotal`, `tax`, `total`, `paid`, `balanceDue`, `hasTax`, `hasPayments`, `notes`, `terms`, `paymentInstructions`, `labels.*` and `metadata.*`.

### Labels and languages

Every printed word comes from `labels`, and dates, numbers and money follow `locale`:

```ts
invoiceView(document, {
  ...parties,
  locale: 'fr-FR',
  labels: {
    titles: { invoice: 'Facture', credit_note: 'Avoir' },
    billTo: 'Facturé à',
    total: 'Total TTC',
    balanceDue: 'Reste à payer',
  },
})
```
