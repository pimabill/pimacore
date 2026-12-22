# pimacore

The umbrella package for PimaCore: a ledger, documents, payments, inventory, approvals and audit trail that run inside your own database transaction, with one import path.

## Install

```bash
pnpm add pimacore
```

Use `pimacore` for an application. It re-exports `@pimacore/core` and every first-party module factory, and its `createErp` installs the audit trail and custom fields, wires the outbox and number sequences, and adds `erp.migrate()`. To keep the dependency graph small in a library or pack, depend on the individual `@pimacore/*` packages instead.

Requires Node.js 22.13 or later, or Deno, Bun or an edge runtime, and a PostgreSQL, MySQL or SQLite driver.

## Quick start

This runs as it stands on in-memory SQLite. It sets up the books, then issues an invoice that posts to the ledger.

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

// A real app grants each role only the permissions it needs.
const me = ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })

const account = (code: string, name: string, type: 'asset' | 'income' | 'liability') =>
  erp.ledger.createAccount(me, {
    code,
    name,
    type,
    normalBalance: type === 'asset' ? 'debit' : 'credit',
    currency: 'UGX',
  })
const receivables = await account('1200', 'Receivables', 'asset')
const revenue = await account('4000', 'Revenue', 'income')
const vat = await account('2200', 'VAT payable', 'liability')

await erp.ledger.createPeriod(me, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
await erp.documents.createTaxCode(me, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
await erp.documents.createPostingRule(me, {
  documentType: 'invoice',
  legs: [
    { role: 'receivable', accountId: receivables.id, direction: 'debit' },
    { role: 'revenue', accountId: revenue.id, direction: 'credit' },
    { role: 'tax', accountId: vat.id, direction: 'credit' },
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
  lines: [
    {
      description: 'Consulting',
      quantity: '1',
      unitPrice: Money.fromDecimal('100000', 'UGX'),
      taxCode: 'VAT18',
    },
  ],
})
```

In a real app, pass your own database client wrapped in `pgExecutor`, `mysqlExecutor` or `sqliteExecutor`, and call `erp.withTx(executor)` inside the transaction your code opened. If that transaction rolls back, the invoice and its journal entry go with it.

## What it does

- **`createErp`**: builds the kernel from the modules you list. It checks that each module's dependencies are installed and that permissions and operation names do not clash.
- **`erp.migrate()`**: creates or upgrades the tables of the kernel and every installed module, for PostgreSQL, MySQL or SQLite.
- **Module factories**: `ledger()`, `parties()`, `catalog()`, `documents()`, `payments()`, `inventory()`, `manufacturing()`, `approvals()` and `settings()`. `audit()` and `fields()` are added for you.
- **Executors and transaction runners** from `@pimacore/storage`: `pgExecutor`, `mysqlExecutor`, `sqliteExecutor`, `nodeSqliteExecutor`, `pgPoolTransactions` and the others.
- **`PimaCoreOperations`**: the type of every built-in operation, for the typed client in `@pimacore/client`.
- **Atomic commands**: pass `transactions` to `createErp` and each command called outside a host transaction runs in a transaction of its own. Pass `outsideTransaction: 'refuse'` to fail such a call before it writes anything.

## Works with

Add only the modules you need. `documents` needs `ledger`, `parties` and `approvals`; `payments` needs `documents`; `inventory` needs `ledger` and `catalog`; `manufacturing` needs `catalog`. `@pimacore/http` and `@pimacore/client` put the same operations behind HTTP.

## Links

- [Quickstart](https://core.pimabill.com/start/quickstart/) and [installation](https://core.pimabill.com/start/installation/)
- [Packages](https://core.pimabill.com/reference/packages/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/pimacore)
- Licence: Apache-2.0
