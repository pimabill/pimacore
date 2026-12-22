# @pimacore/ui-core

Framework-free building blocks for PimaCore screens: exact money formatting and parsing, calendar dates, TanStack Query options, and financial statements as table rows.

## Install

```bash
pnpm add @pimacore/ui-core @pimacore/core
```

It has no UI framework dependency and works in React, Vue, Solid, Svelte, Angular or plain scripts. It depends on `@pimacore/core` and `@pimacore/client`, and the example uses `Money` from core.

## Quick start

```ts
import { Money } from '@pimacore/core'
import { addDays, formatDate, formatMoney, parseMoney, today } from '@pimacore/ui-core'
import { expect, it } from 'vitest'

const total = Money.of(1_711_000n, 'UGX')
const shown = formatMoney(total, { locale: 'en-UG' })

// What a person typed in an amount field. It never rounds: too many decimals is an error.
const typed = parseMoney('1.234,50', 'EUR', { locale: 'de-DE' })
const amount = typed.ok ? typed.value : null
const tooPrecise = parseMoney('12.345', 'USD')

// Calendar days stay calendar days in every time zone.
const due = addDays('2026-06-15', 30)
const label = formatDate(due, { locale: 'en-GB', style: 'long' })
const startOfDay = today('Africa/Kampala')
```

## What it does

- **`formatMoney` and `formatMinor`**: use the platform's `Intl.NumberFormat` on the exact decimal string, so large amounts print correctly and every currency shows its own decimals. Options cover locale, symbol or code, sign and accounting style.
- **`parseMoney`**: reads what a person typed, following the locale's separators. It never rounds: more decimals than the currency has is an error with a reason (`empty`, `invalid` or `precision`).
- **Dates**: `formatDate`, `today` and `addDays` work on `YYYY-MM-DD` calendar days, so a day is the same day in every time zone.
- **Query options**: `operationQuery`, `operationMutation`, `operationKey` and `pimacoreKey` return plain objects in the shape TanStack Query takes. TanStack Query is not a dependency.
- **Statements as rows**: `profitAndLossRows`, `balanceSheetRows` and `agingTable` turn the ledger and aging reports into rows with stable keys and `Money` amounts. Every label can be replaced.

## Works with

`@pimacore/client` supplies the data, and `@pimacore/core` supplies `Money`. The shadcn components use it.

## Links

- [Building interfaces guide](https://core.pimabill.com/guides/ui-core/)
- [API reference](https://core.pimabill.com/reference/api/ui-core/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/ui-core)
- Licence: Apache-2.0
