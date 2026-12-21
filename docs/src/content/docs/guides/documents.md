---
title: Documents
description: Edit drafts, post lines to their own accounts, and void posted documents.
---

Quotes, orders, invoices, bills, credit notes and receipts are documents. A document starts as a draft and changes only through the commands below. Invoices, bills, credit notes and receipts post to the ledger with their posting rule.

## Edit a draft

Change a draft's party, dates, lines or metadata with `updateDraft`. Fields you leave out keep their value. Lines, when given, replace all of the draft's lines, and the totals are recomputed:

```ts
const draft = await erp.documents.updateDraft(ctx, draftId, {
  dueOn: '2026-07-15',
  lines: [{ description: 'Consulting', quantity: '2', unitPrice: Money.fromDecimal('100000', 'UGX'), taxCode: 'VAT18' }],
})
```

Only drafts change. A document waiting for approval is returned to draft by `reject`, and can be edited and submitted again. Once approved, posted or void, an edit fails with `CONFLICT`. Correct a posted document with a credit note, or void it.

## Post a line to its own account

By default every line's amount posts to the posting rule's revenue account (invoices and credit notes) or expense account (bills). Give a line an `accountId` to post it somewhere else:

```ts
await erp.documents.createDraft(ctx, 'invoice', {
  partyId: customer.id,
  currency: 'UGX',
  idempotencyKey: 'invoice-1043',
  lines: [
    { description: 'Consulting', quantity: '1', unitPrice: Money.fromDecimal('100000', 'UGX') },
    { description: 'Workshop seats', quantity: '2', unitPrice: Money.fromDecimal('30000', 'UGX'), accountId: training.id },
  ],
})
```

The workshop's 60,000 posts to `training`, the consulting to the rule's revenue account, and tax and the receivable as the rule says. The line's account takes the direction of the rule leg it replaces, so the rule still needs that leg. The account must accept postings and be kept in the document's currency, or in any currency. Receipts post only by their rule and refuse a line account.

## Receive stock into a lot from a bill

A bill line for an item the inventory module tracks by lot names the lot the stock goes into, and its last day of use for an item tracked with expiry:

```ts
await erp.documents.issue(ctx, 'bill', {
  partyId: supplier.id,
  currency: 'UGX',
  idempotencyKey: 'bill-5521',
  lines: [
    {
      description: 'Amoxicillin 500mg',
      itemId: amoxicillin.id,
      quantity: '20',
      unitPrice: Money.fromDecimal('5000', 'UGX'),
      lot: 'AX-1',
      expiresOn: '2027-03-31',
    },
  ],
})
```

`lot` and `expiresOn` are for bill lines of catalog items only, and `expiresOn` needs `lot`; anything else fails with `INVALID_INPUT`. Documents store them with the line and return them as `lot` and `expiresOn` (null when not given). What a lot is and how it is received are in the [Inventory guide](../inventory/#lots-and-expiry).

## Record a fiscal result

Some places require an invoice to be signed by an authority, which gives it a fiscal number and a code to print. PimaCore does not talk to any authority. It gives your own module somewhere to keep the answer, and stops a signed document from being voided.

1. Subscribe to `document.posted` through the [outbox relay](../../concepts/events/) and send the document to the authority.
2. Record what comes back with `recordFiscalResult`. It needs `documents.fiscal` and works on a posted document only.

```ts
await erp.documents.recordFiscalResult(ctx, {
  documentId,
  authority: 'tax_office', // your own name for it; one record per document and authority
  status: 'signed',
  fiscalNumber: 'FN-1001',
  verificationCode: 'VC-77',
  qrPayload: 'qr:FN-1001',
  deviceId: 'device-1',
})
```

`status` is `pending`, `signed` or `failed`. A signed result needs `fiscalNumber`; a failed one needs `errorCode` and may carry `errorMessage`. `signedAt` (ISO 8601) defaults to the time of recording. Recording again replaces the record:

- `pending` can become `signed` or `failed`.
- `failed` can go back to `pending` for a retry, or stay `failed` with a new error. It cannot become `signed` without being `pending` first.
- `signed` is final. Recording the same answer again changes nothing; any other answer fails with `FISCAL_TRANSITION_INVALID`.

Every document carries its records as `fiscal`, one entry per authority with `status`, `fiscalNumber`, `verificationCode`, `qrPayload`, `deviceId`, `signedAt`, `errorCode`, `errorMessage` and `updatedAt`. The list is empty until a result is recorded.

A document with a `signed` record cannot be voided: `void` fails with `DOCUMENT_FISCALISED`. Issue a credit note for it instead, and record the credit note's result the same way. Pending and failed records do not block a void. Run `erp.migrate()` after upgrading.

## Void a posted document

```ts
await erp.documents.void(ctx, invoiceId, 'Issued to the wrong customer')
```

Voiding a posted document reverses its journal, dated the document's own date unless you pass another as the fourth argument. A document with payments allocated to it cannot be voided until they are unallocated. Find the reversal from the document's journal:

```ts
const journal = await erp.ledger.getJournal(ctx, document.journalId)
journal.reversedBy // id of the reversing journal
```
