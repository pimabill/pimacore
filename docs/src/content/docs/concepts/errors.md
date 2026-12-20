---
title: Errors
description: Every failure is an ErpError with a stable code and a fix.
---

Every error PimaCore throws on purpose is an `ErpError`:

```ts
import { isErpError } from 'pimacore'

try {
  await erp.ledger.post(ctx, input)
} catch (error) {
  if (isErpError(error)) {
    error.code       // stable, e.g. 'PERIOD_CLOSED'
    error.message    // what happened
    error.fix        // what to do about it
    error.retryable  // true only when retrying the whole transaction is correct
    error.details    // structured context, e.g. { path: 'lines[1].amount' }
  }
  throw error
}
```

`error.toJSON()` gives the same fields, ready for an API response.

## Codes

| Code | Meaning |
|---|---|
| `INVALID_INPUT` | Input failed validation; `details.path` names the field |
| `NOT_FOUND` | The record does not exist in this tenant |
| `FORBIDDEN` | The context lacks the required permission, or the tenant does not match |
| `CONFLICT` | The operation is not allowed in the record's current state |
| `APPROVAL_REQUIRED` | The approval rule covers this document and it has not been approved; submit it and have a different user approve it |
| `IDEMPOTENCY_CONFLICT` | The idempotency key was already used with a different payload |
| `RETRYABLE_CONFLICT` | A concurrent transaction won a race; retry the whole transaction |
| `PERIOD_CLOSED` | The date falls in a closed accounting period |
| `JOURNAL_UNBALANCED` | Debits and credits differ for a currency |
| `ACCOUNT_NOT_POSTABLE` | The account does not accept postings |
| `CURRENCY_UNKNOWN` | The currency is not in the registry |
| `NEGATIVE_BALANCE` | The posting would breach the account's balance constraint |
| `INSUFFICIENT_STOCK` | A stock move would take more of an item out of a location than it holds |
| `SCHEMA_OUTDATED` | Run `erp.migrate()` |
| `MIGRATION_FAILED` · `MIGRATION_CHECKSUM_MISMATCH` | A migration step failed, or an applied step changed |
| `MODULE_INVALID` | The module configuration is invalid, for example a missing dependency |
| `TRANSACTION_OWNED_BY_HOST` | Something tried to begin or commit; the transaction is yours |
| `TRANSACTION_REQUIRED` | A command was called outside a transaction on an `Erp` created with `outsideTransaction: 'refuse'`; use `withTx` or pass `transactions` |

## Retrying

Only retry when `error.retryable` is `true`, and always retry the **whole** transaction, not just the failed call. Because writes are idempotent by key, the retry replays the winning result rather than writing twice. See [Your transaction](../transactions/#retries).
