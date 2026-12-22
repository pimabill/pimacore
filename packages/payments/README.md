# @pimacore/payments

Money in and out, recorded once and allocated against documents, with partial and over-payments handled.

## Install

```bash
pnpm add @pimacore/payments
```

Apps normally install `pimacore`, which re-exports `payments()`. Install `@pimacore/payments` on its own for a library or pack that needs its types.

## Quick start

Record a receipt and allocate it to an invoice. The example needs `ledger`, `parties`, `approvals`, `documents` and `settings`.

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
  payments,
  settings,
} from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger(), parties(), approvals(), documents(), settings(), payments()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const account = (code: string, name: string, type: 'asset' | 'income') =>
  erp.ledger.createAccount(me, {
    code,
    name,
    type,
    normalBalance: type === 'asset' ? 'debit' : 'credit',
    currency: 'UGX',
  })
const bank = await account('1010', 'Bank', 'asset')
const suspense = await account('1900', 'Payment suspense', 'asset')
const receivables = await account('1100', 'Receivables', 'asset')
const revenue = await account('4000', 'Revenue', 'income')

await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.settings.set(me, 'payments.bank_account_id', bank.id)
await erp.settings.set(me, 'payments.suspense_account_id', suspense.id)
await erp.documents.createPostingRule(me, {
  documentType: 'invoice',
  legs: [
    { role: 'receivable', accountId: receivables.id, direction: 'debit' },
    { role: 'revenue', accountId: revenue.id, direction: 'credit' },
  ],
})

const customer = await erp.parties.create(me, {
  kind: 'organisation',
  displayName: 'Gate Customer Ltd',
  roles: ['customer'],
})
const invoice = await erp.documents.issueInvoice(me, {
  partyId: customer.id,
  currency: 'UGX',
  occurredOn: '2026-06-15',
  idempotencyKey: 'invoice-1042',
  lines: [{ description: 'Consulting', quantity: '1', unitPrice: Money.of(100_000n, 'UGX') }],
})

const payment = await erp.payments.record(me, {
  partyId: customer.id,
  direction: 'in',
  amount: invoice.total,
  occurredOn: '2026-06-16',
  method: 'bank',
  idempotencyKey: 'receipt-1042',
})
await erp.payments.allocate(me, payment.id, [{ documentId: invoice.id, amount: invoice.total }])

const settled = await erp.documents.get(me, invoice.id)
```

## What it does

- **Record**: `record` stores a payment in or out, by `cash`, `bank`, `mobile_money`, `card` or `other`. It posts to the ledger and takes an `idempotencyKey`, so a retried request records one payment.
- **Allocate**: `allocate` applies a payment to one or more documents. A partial payment leaves the document open. An over-payment leaves the remainder unallocated.
- **Unallocate**: `unallocate` takes a payment back from a document.
- **Status**: a payment is `recorded`, `partially_allocated` or `allocated`, and a fully allocated document becomes `paid`.
- **Lookup**: `get`, `list` and `allocations`.
- **`verify`**: checks that allocations and document status agree.

## Works with

Needs `documents`, `ledger` and `parties`. Set `payments.bank_account_id` and `payments.suspense_account_id` (and `payments.cash_account_id` for cash) in `settings`, or pass the accounts as the `accounts` option.

## Links

- [Quickstart: take payment](https://core.pimabill.com/start/quickstart/)
- [API reference](https://core.pimabill.com/reference/api/payments/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/payments)
- Licence: Apache-2.0
