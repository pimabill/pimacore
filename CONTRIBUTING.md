# Contributing to PimaCore

Thanks for helping. This project is small on purpose and strict on correctness: money and audit are involved, so the review bar is higher than a typical library.

## Before you start

- Read the [pack guide](https://pimabill.github.io/pimacore/guides/writing-a-pack/): core modules follow the same contract as packs.
- For a feature, open an issue first. Core holds only what nearly every business needs and what is neutral across countries and industries; anything else belongs in a pack.
- For a bug, include the engine, version, placement (shared/schema/database/single) and a minimal reproduction.

## Setup

Requires Node 22.13+ and pnpm 12.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm lint
```

SQLite tests always run. PostgreSQL and MySQL suites run when their URLs are set, and are reported as skipped otherwise:

```bash
PIMACORE_TEST_PG_URL=postgres://user:pass@localhost:5432/db pnpm test
PIMACORE_TEST_MYSQL_URL=mysql://root:pass@localhost:3306/db pnpm test
```

## Making a change

1. Branch from `main`.
2. Keep the layering: `core` ← `storage` ← modules ← surfaces. Modules call each other only through a declared internal API (`deps` / `provides`) or an event, never by importing another module's internals.
3. Add a test that fails before the change. A bug fix starts with a regression vector.
4. Update the docs (`docs/src/content/docs`, preview with `pnpm docs:dev`) and the module manifest if the public API changed, and record the new surface with `pnpm api:report`.
5. Never edit a released migration step; add a new one, then record it with `pnpm migrations:lock`. The test suite fails if a recorded step changes.
6. Add a changeset for every published package that changed:

   ```bash
   pnpm changeset
   ```

7. Run the full gate: `pnpm typecheck && pnpm test && pnpm build && pnpm lint && pnpm migrations:check && pnpm api:check && pnpm check:packages`.
8. Sign off your commits (DCO, below) and open the PR.

## Definition of done

- [ ] Types are strict; no `any`, no non-null assertions.
- [ ] New SQL is tested on every engine it claims, or explicitly capability-gated.
- [ ] New public API has a doc comment and appears in `describe()`.
- [ ] Money is `bigint` minor units; no floats anywhere near it.
- [ ] Every new mutation is a command and records audit.
- [ ] `tenant_id` is in every key and every predicate.
- [ ] A changeset exists.
- [ ] Docs updated.

## DCO

Every commit must carry a Developer Certificate of Origin sign-off. Add it with:

```bash
git commit -s -m "feat(ledger): add period close"
```

This certifies that you wrote the change or have the right to submit it under the project licence (Apache-2.0). The full text is at <https://developercertificate.org>. PRs without sign-off are not merged.

## Commit style

Conventional commits, scoped by package:

```
feat(ledger): add gapless numbering per series
fix(storage): use SET LOCAL for schema switching
docs: document schema-per-tenant placement
chore(ci): add Postgres 18 to the matrix
```

## Code style

Biome enforces formatting and the main lint rules. Beyond that:

- Prefer a small function with a name over a comment explaining a large one.
- Errors carry a stable code, a message, a `fix` and a `retryable` flag.
- No runtime dependency in `core` beyond `node:crypto`.
- No `Date.now()` in domain code; take a `Clock`.
- No `JSON.parse` of untrusted input without a schema check.

## Review

- One approval is enough for docs and tests; two for ledger, audit, storage or a migration.
- A reviewer may ask for a vector instead of an argument. That is normal.
- Accountant fixtures change only with a note explaining the accounting reason.

## Releasing

Maintainers only. The release workflow opens a version PR from changesets; merging it publishes to npm with provenance.
