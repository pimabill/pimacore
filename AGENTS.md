# AGENTS.md

Instructions for coding agents working in this repository. Humans: see [CONTRIBUTING.md](./CONTRIBUTING.md).

## Project

PimaCore is an embedded business core for TypeScript: ledger, documents, payments, approvals, parties, catalog, settings, custom fields and audit. It runs inside the host application's own database transaction on PostgreSQL, MySQL or SQLite. pnpm monorepo; packages in `packages/*`, docs site in `docs/` (Astro Starlight).

## Commands

```bash
pnpm install
pnpm typecheck          # all packages
pnpm test               # vitest; SQLite always, live engines when URLs are set
pnpm lint               # biome; `pnpm format` fixes
pnpm build
pnpm migrations:check   # fails if a recorded migration step changed
pnpm api:check          # fails if the public API differs from api-report.json; `pnpm api:report` updates it
pnpm check:packages     # publint and arethetypeswrong on every published package (after build)
pnpm docs:dev           # docs site
```

Live engines: set `PIMACORE_TEST_PG_URL` and `PIMACORE_TEST_MYSQL_URL` (e.g. `postgres://pimacore:pimacore@localhost:55432/pimacore`, `mysql://root:pimacore@localhost:53306/pimacore`). Run the full suite on all three engines before declaring a change to storage, ledger, documents, payments or approvals done.

## Rules

- **Money** is `Money` (bigint minor units). Never use JavaScript numbers for amounts. Quantities are decimal strings.
- **Tenancy**: every table leads with `tenant_id`; query through `scopedTable`, never raw table access.
- **Transactions** belong to the host. Never begin, commit or roll back. Commands run in savepoints (`withSavepoint`).
- **State changes** are commands (`defineCommand`) with an input schema (`s`), a declared permission, and `cx.audit(...)`, or `cx.unchanged(reason)` on paths that write nothing.
- **Migrations are append-only.** Never edit a released step; add a new one and run `pnpm migrations:lock`.
- **Errors** are `ErpError` with a stable `code` and a specific `fix`. Use `retryable: true` only when retrying the whole host transaction is correct.
- **Locking order** when a command locks rows across modules: period → payment → document → approval request → accounts sorted by id. Inside inventory: the `inventory_item` row, then `inventory_lot_balance` rows sorted by `(location_id, lot_id)`.
- **Strict types**: no `any`, no non-null assertions (Biome enforces both).
- **Tests**: a bug fix starts with a failing test. Shared engine helpers live in `@pimacore/test-kit`.
- **Events**: react inside the transaction with a manifest `on` handler (listed in `listensTo`); deliver to other systems through the outbox relay.
- **Docs**: public docs describe behaviour and usage only. Update `docs/src/content/docs` when the public API changes, and add a changeset for published packages.
