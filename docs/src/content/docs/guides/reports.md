---
title: Financial reports
description: Profit and loss, balance sheet, and receivables and payables aging.
---

The ledger produces a profit and loss statement and a balance sheet. Documents produce an aging of what customers owe you and what you owe suppliers. Each report covers one currency at a time and comes straight from posted journals and documents, so it always matches the trial balance.

All amounts are minor units as strings (`"1500000"` is UGX 1,500,000; `"1050"` is USD 10.50), the same as the trial balance.

## Profit and loss

```ts
const pl = await erp.ledger.profitAndLoss(ctx, {
  from: '2026-01-01',
  to: '2026-03-31',
  currency: 'UGX',
})
pl.income.total   // "2800000"
pl.expenses.total // "1200000"
pl.netIncome      // "1600000": positive is a profit
```

`income` and `expenses` list every account of that type that moved in the range, sorted by code, with each account's `parentId` so you can show a tree. Income is positive when in credit and expenses when in debit. A contra account, such as refunds kept under income, shows a negative amount and reduces the total.

Reversed journals are included together with their reversals, so they net to zero.

## Balance sheet

```ts
const bs = await erp.ledger.balanceSheet(ctx, { asOf: '2026-03-31', currency: 'UGX' })
bs.assets.total               // "14000000"
bs.liabilities.total          // "400000"
bs.equity.total               // "10000000"
bs.currentEarnings            // "3600000"
bs.totalLiabilitiesAndEquity  // "14000000"
bs.balanced                   // true
```

`currentEarnings` is income less expenses still sitting in income and expense accounts at `asOf`. Closing a period does not move them to equity, so the balance sheet shows them here and still balances. If you post your own closing journal to retained earnings, those accounts are zero and `currentEarnings` shrinks to match.

## Aging

Give invoices and bills a due date:

```ts
await erp.documents.issue(ctx, 'invoice', {
  partyId: student.id,
  currency: 'UGX',
  occurredOn: '2026-02-01',
  dueOn: '2026-02-28',
  idempotencyKey: 'fees-2026-s1-amina',
  lines: [{ description: 'Semester 1 tuition', quantity: '1', unitPrice: Money.of(1_500_000n, 'UGX') }],
})
```

`dueOn` must not be before `occurredOn`. Without it, the document is due on its own date.

```ts
const aging = await erp.documents.aging(ctx, { kind: 'receivable', asOf: '2026-04-30' })
aging.buckets.map((bucket) => bucket.label) // ['current', '1-30', '31-60', '61-90', 'over 90']
aging.rows[0]
// { partyId, partyName: 'Amina', currency: 'UGX',
//   amounts: ['1000000', '500000', '0', '0', '0'], total: '1500000', documents: 2 }
aging.totals // one row per currency
```

- `kind: 'receivable'` ages posted invoices; `'payable'` ages posted bills.
- "current" is everything not yet overdue. A document is overdue the day after its due date.
- `buckets` sets your own bands in days overdue: `[7, 14, 30]` gives current, 1-7, 8-14, 15-30, over 30.
- `asOf` defaults to today. It sets the day ages are counted to and leaves out documents dated after it. The balances are the documents' current outstanding amounts.
- `currency` limits the report to one currency.

## Journals and account activity

List journals, newest first, filtered by account, dates, source or status:

```ts
const journals = await erp.ledger.listJournals(ctx, {
  accountId: bank.id,
  from: '2026-03-01',
  to: '2026-03-31',
  limit: 50,
})
```

Each journal carries its `memo`, and `reversedBy`: the id of the journal that reversed it, or `null`. A line with no memo of its own shows the journal's in account activity.

For one account's statement over a period, with its opening and closing balance and a running balance on every line:

```ts
const activity = await erp.ledger.accountActivity(ctx, {
  accountId: bank.id,
  from: '2026-03-01',
  to: '2026-03-31',
})
activity.opening  // balance at the end of 28 February
activity.lines    // each with amount (debit positive) and balance after it
activity.closing  // balance at the end of 31 March
```

Name a `currency` for an account that accepts more than one.

## Over HTTP and for agents

The reports are queries like any other: `ledger.report.profit_and_loss`, `ledger.report.balance_sheet` and `documents.report.aging`. They need `ledger.read` and `documents.read`, and appear in `erp.describe()`, the [HTTP API](../http-api/) and its OpenAPI document.
