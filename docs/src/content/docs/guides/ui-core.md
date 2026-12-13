---
title: Building interfaces
description: Format and parse money exactly, fetch with TanStack Query, and lay out financial statements, in any UI framework.
---

`@pimacore/ui-core` holds what every PimaCore screen needs, without tying you to a framework: exact money formatting and parsing, calendar dates, query options for TanStack Query, and statements as table rows. It pairs with the [typed client](../client/).

```bash
pnpm add @pimacore/ui-core @pimacore/client
```

## Money

`formatMoney` uses the platform's `Intl.NumberFormat`, fed the exact decimal string, so amounts beyond the range of a JavaScript number print correctly and every currency shows its own decimals.

```ts
import { formatMoney, formatMinor } from '@pimacore/ui-core'

formatMoney(invoice.total, { locale: 'en-UG' })                 // USh 1,711,000
formatMoney(Money.of(-1234n, 'USD'), { accounting: true })       // ($12.34)
formatMoney(amount, { display: 'code' })                         // USD 12.34
formatMinor(report.netIncome, report.currency)                   // report totals arrive as minor-unit strings
```

| Option | Values |
| --- | --- |
| `locale` | Any BCP 47 locale. Defaults to the runtime's |
| `display` | `symbol` (default), `narrowSymbol`, `code`, `name`, `none` |
| `sign` | `auto` (default), `always`, `exceptZero`, `negative`, `never` |
| `accounting` | Negatives in parentheses |
| `registry` | A `CurrencyRegistry` for currencies beyond ISO 4217. Their `symbol` is used |

`parseMoney` reads what a person typed into an amount field. Group and decimal separators follow the locale, and the currency's own code and symbols are ignored. It never rounds: more decimals than the currency has is an error, so the form can say so.

```ts
const result = parseMoney(input.value, 'EUR', { locale: 'de-DE' }) // "1.234,50"
if (result.ok) {
  save(result.value)            // Money: 1234.50 EUR
} else {
  showError(result.message)     // result.reason: 'empty' | 'invalid' | 'precision'
}
```

## Dates

PimaCore's dates are calendar days, `YYYY-MM-DD`. `formatDate` prints the same day in every time zone; `today(timeZone?)` and `addDays` work on the same form.

```ts
formatDate('2026-06-15', { locale: 'en-GB', style: 'long' }) // 15 June 2026
addDays(today('Africa/Kampala'), 30)                         // a due date
```

## Fetching with TanStack Query

`operationQuery` and `operationMutation` return options in the shape TanStack Query takes, in React, Vue, Solid, Svelte or Angular. They are plain objects: TanStack Query is not a dependency.

```tsx
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { operationMutation, operationQuery, pimacoreKey } from '@pimacore/ui-core'
import { erp } from './erp-client'

function Customers() {
  const queryClient = useQueryClient()
  const customers = useQuery(operationQuery(erp, 'parties.party.list'))
  const create = useMutation({
    ...operationMutation(erp, 'parties.party.create'),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: pimacoreKey }),
  })
  // customers.data is typed from the operation
}
```

Keys are `['pimacore', name, input]`. A command can change what any query returns (posting an invoice moves ledger balances), so invalidate `pimacoreKey` after one succeeds.

## Statements and aging as rows

`profitAndLossRows` and `balanceSheetRows` turn the [financial reports](../reports/) into rows to render as a table: section headings, accounts nested under their parent account, totals and the grand total, each with a stable `key` and `Money` amounts. The balance sheet places current earnings inside equity, so every total matches the report.

```tsx
const report = await erp.run('ledger.report.balance_sheet', { asOf, currency: 'UGX' })

for (const row of balanceSheetRows(report, { labels: { equity: 'Capital' } })) {
  // row.kind: 'section' | 'account' | 'total' | 'grand-total'
  // row.depth for indentation, row.amount (Money or null), row.code, row.accountId
}
```

`agingTable(report)` turns the aging report into columns (one per bucket) and rows of `Money`, with a totals row per currency.

Every label can be replaced through `labels`, for translation or your own wording.
