---
title: Conformance
description: What "supported" means, the test layers and the engine matrix.
---

An engine, adapter or pack is **supported** when the conformance suite passes against the real database. Documentation does not create support; tests do.

## 1. Profiles

Every database is migrated with one profile, set through `config.profile`:

| Profile | Schema | Purpose |
|---|---|---|
| `full` | Foreign keys and check constraints the dialect supports | Production default |
| `guardless` | Keys and indexes only | Proves the library's own invariants are sufficient without database guards |

An engine must pass both. A rule that holds only because of a database constraint is a bug in the library. A database keeps the profile it was first migrated with.

## 2. Test layers

### 2.1 Vectors

Plain JSON files in `packages/testing/vectors/`. They are executable specifications that do not depend on TypeScript, and they run unchanged on every engine and profile.

```json
{
  "name": "invoice-and-partial-payment",
  "currency": "UGX",
  "steps": [
    { "op": "post", "key": "inv-1", "lines": [
      { "account": "1100", "debit": 100000 },
      { "account": "4000", "credit": 100000 }
    ]},
    { "op": "post", "key": "inv-1", "lines": [
      { "account": "1100", "debit": 100000 },
      { "account": "4000", "credit": 100000 }
    ], "expect": "replayed" },
    { "op": "reverse", "of": "inv-1", "key": "rev-1" }
  ],
  "expect": { "balances": { "1100": 0, "4000": 0 }, "journals": 2 }
}
```

- Amounts are integers in minor units, or decimal strings where a rounding case needs them.
- Every step has an explicit idempotency key. Replay is a first-class assertion.
- A vector never depends on wall-clock time; the clock is fixed per run.

### 2.2 Business flow

Invoice → approve → post → pay → allocate → unallocate → void → reverse, over the full module set. The trial balance must reconcile at each stage and the audit trail must verify at the end. Runs on every engine in both profiles.

### 2.3 Concurrency

On PostgreSQL and MySQL, on separate connections:

| Scenario | Assertion |
|---|---|
| Parallel postings | All succeed; journal numbers are unique; the balance equals the sum |
| Two postings with the same idempotency key | One posts; the other gets `RETRYABLE_CONFLICT` and replays on retry |
| Two postings with the same key and different payloads | The second fails with `IDEMPOTENCY_CONFLICT` |
| Parallel draws from a new number sequence | No duplicate, no gap, no deadlock |

### 2.4 Failure

- A command that fails rolls back its own writes and leaves the host transaction usable, on every engine.
- A command that would change state without an audit entry is refused.
- A migration that fails halfway can be resumed.
- A failed audit insert rolls back the change it describes.

### 2.5 Isolation

- No query returns another tenant's rows.
- Idempotency keys and number sequences are scoped per tenant.

### 2.6 Property

Random sequences of postings, reversals and replays across period boundaries. Every posted journal sums to zero per currency, rebuilt balances equal incrementally read ones, and replay never creates a second journal.

### 2.7 Audit

A clean trail verifies. Editing, deleting or reordering an event, removing the oldest or newest events, and removing or corrupting an anchor are all detected.

## 3. Support matrix

| Engine | Status | Evidence |
|---|---|---|
| PostgreSQL 16 | Supported | CI, `full` and `guardless` |
| MySQL 8.4 LTS | Supported | CI, `full` and `guardless` |
| SQLite 3.35+ (`node:sqlite`, better-sqlite3) | Supported | CI, `full` and `guardless` |

Other versions of these engines are expected to work but are not tested in CI.

## 4. Running the suite

```bash
pnpm test                                                      # SQLite
PIMACORE_TEST_PG_URL=postgres://user:pass@localhost:5432/db pnpm test
PIMACORE_TEST_MYSQL_URL=mysql://root:pass@localhost:3306/db pnpm test
```

Suites for an engine without a URL are reported as skipped, never as passed.

## 5. Adding an engine

1. Implement `SqlExecutor` for the client (see [Writing an adapter](../../guides/writing-an-adapter/)).
2. Declare the dialect's capabilities honestly. A missing capability is fine; a false one is not.
3. Run the full suite in both profiles and include the result in the PR.
4. When the suite fails, fix the library, not the test, unless the test encodes one engine's assumption. In that case, move the assumption behind a capability.
