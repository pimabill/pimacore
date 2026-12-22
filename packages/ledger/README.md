# @pimacore/ledger

A double-entry ledger: accounts, periods, balanced journals posted once, reversals, balances, and the trial balance, profit and loss and balance sheet.

## Install

```bash
pnpm add @pimacore/ledger
```

Apps normally install `pimacore`, which re-exports `ledger()` and wires `createErp`. Install `@pimacore/ledger` on its own for a library or pack that needs its types or posts journals.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, ledger, Money, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [ledger()],
})
await erp.migrate()

const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const cash = await erp.ledger.createAccount(me, {
  code: '1000',
  name: 'Cash',
  type: 'asset',
  normalBalance: 'debit',
  currency: 'UGX',
})
const sales = await erp.ledger.createAccount(me, {
  code: '4000',
  name: 'Sales',
  type: 'income',
  normalBalance: 'credit',
  currency: 'UGX',
})
await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })

// A debit is positive, a credit negative. The journal must balance.
const posted = await erp.ledger.post(me, {
  occurredOn: '2026-06-15',
  currency: 'UGX',
  idempotencyKey: 'sale-2001',
  lines: [
    { accountId: cash.id, amount: Money.of(50_000n, 'UGX') },
    { accountId: sales.id, amount: Money.of(-50_000n, 'UGX') },
  ],
})

const trial = await erp.ledger.trialBalance(me, '2026-12-31')
```

## What it does

- **Accounts**: a chart of accounts with a type (`asset`, `liability`, `equity`, `income` or `expense`), a normal balance and a currency.
- **Periods**: open, close and reopen date ranges. Posting into a closed period fails with `PERIOD_CLOSED`.
- **Journals**: `post` takes lines that must balance per currency, in `Money`. A debit is positive and a credit is negative. Every journal has an `idempotencyKey`, so posting the same request again returns the first journal instead of posting twice.
- **Reversals**: `reverse` posts the opposite of a journal, once.
- **Balances and reports**: `balanceAsOf`, `accountActivity`, `trialBalance`, `profitAndLoss` and `balanceSheet`.
- **`verify` and `rebuild`**: check that journals balance and that stored balances match them, and rebuild balances from the journals.

## Works with

`documents`, `payments`, `inventory` and `manufacturing` post their journals through it, so install it with them. It needs no other module.

## Links

- [Financial reports](https://core.pimabill.com/guides/reports/) and [money](https://core.pimabill.com/concepts/money/)
- [API reference](https://core.pimabill.com/reference/api/ledger/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/ledger)
- Licence: Apache-2.0
