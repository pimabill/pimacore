# @pimacore/documents

Invoices, bills, credit notes and the rest of a business's documents, with exact-decimal lines, per-line tax, gapless numbering, approval, posting to the ledger and aging.

## Install

```bash
pnpm add @pimacore/documents
```

Apps normally install `pimacore`, which re-exports `documents()`. Install `@pimacore/documents` on its own for a library or pack that needs its types or posts documents.

## Quick start

A draft goes through approval, then posts to the ledger. The example needs `ledger`, `parties` and `approvals`.

```ts
import { DatabaseSync } from 'node:sqlite'
import {
  approvals,
  createErp,
  ctx,
  documents,
  ledger,
  Money,
  nodeSqliteExecutor,
  parties,
} from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger(), parties(), approvals(), documents()],
})
await erp.migrate()

const maker = ctx({ actor: { id: 'u_maker', type: 'user' }, permissions: erp.permissions })
const checker = ctx({ actor: { id: 'u_checker', type: 'user' }, permissions: erp.permissions })

const account = (code: string, name: string, type: 'asset' | 'income' | 'liability') =>
  erp.ledger.createAccount(maker, {
    code,
    name,
    type,
    normalBalance: type === 'asset' ? 'debit' : 'credit',
    currency: 'UGX',
  })
const receivables = await account('1200', 'Receivables', 'asset')
const revenue = await account('4000', 'Revenue', 'income')
const vat = await account('2200', 'VAT payable', 'liability')

await erp.ledger.createPeriod(maker, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.documents.createTaxCode(maker, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
await erp.documents.createPostingRule(maker, {
  documentType: 'invoice',
  legs: [
    { role: 'receivable', accountId: receivables.id, direction: 'debit' },
    { role: 'revenue', accountId: revenue.id, direction: 'credit' },
    { role: 'tax', accountId: vat.id, direction: 'credit' },
  ],
})
// Every document needs one approver who is not the person who submitted it.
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
await erp.documents.approve(checker, draft.id, 'Looks right')
const posted = await erp.documents.post(maker, draft.id)
```

`erp.documents.issueInvoice` creates and posts in one call, and submits for approval instead when a rule covers the total.

## What it does

- **Kinds**: quotes, orders, invoices, bills, credit notes and receipts. Invoices, bills, credit notes and receipts post to the ledger.
- **Lines**: quantities are decimal strings and prices are `Money`. Each line can carry a tax code, and tax rounds half-up line by line. A line can post to its own account.
- **Life cycle**: draft, pending approval, approved, posted, partially paid, paid or void. Only drafts can be edited. Correct a posted document with a credit note, or void it.
- **Tax codes and posting rules**: you say which accounts each kind of document posts to. A document without a rule refuses to post.
- **Numbering**: gapless per tenant and series.
- **Aging**: receivables and payables aging reports.
- **Stock**: with `inventory`, posting an invoice or bill moves the stock of tracked items, picking lots by the usual rules. Bill lines can name a `lot` and `expiresOn`.
- **Fiscal results**: `recordFiscalResult` stores what a tax authority answered for a posted document: `pending`, `signed` or `failed`, with the fiscal number, verification code and QR payload, for systems such as EFRIS. A document with a signed record cannot be voided (`DOCUMENT_FISCALISED`); issue a credit note instead.

## Works with

Needs `ledger`, `parties` and `approvals`. Add `catalog` so lines can name items, `settings` for configured accounts, `payments` to take money against documents, and `inventory` to move stock with them.

## Links

- [Documents guide](https://core.pimabill.com/guides/documents/) and [quickstart](https://core.pimabill.com/start/quickstart/)
- [API reference](https://core.pimabill.com/reference/api/documents/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/documents)
- Licence: Apache-2.0
