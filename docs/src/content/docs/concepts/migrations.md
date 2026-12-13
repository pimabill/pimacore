---
title: Migrations and profiles
description: How pimacore creates and upgrades its tables in your database.
---

## Running migrations

```ts
const report = await erp.migrate()
console.log(report.applied) // ids of the steps applied this run
```

- **Idempotent**: applied steps are recorded, so running `migrate()` on every deploy is safe.
- **Resumable**: each step is a single statement. If a run fails halfway, including on MySQL, where DDL auto-commits, the next run continues from the failed step.
- **Checksummed**: every applied step's checksum is recorded. If the SQL of an applied step would differ, `migrate()` fails with `MIGRATION_CHECKSUM_MISMATCH` instead of silently diverging.
- **Explicit**: `createErp` never touches the database. Migrations run only when you call `migrate()`.

pimacore's tables are named after their module (`ledger_journal`, `document_line`, `audit_event`, `pimacore_migrations`, …) and live beside your own tables. pimacore never touches tables it did not create.

## Profiles

The profile decides which database-level guards are created:

| Profile | Schema |
|---|---|
| `full` (default) | Foreign keys and check constraints, as the engine supports them |
| `guardless` | Keys and indexes only |

```ts
await createErp({ db, modules, config: { profile: 'guardless' } })
```

pimacore enforces every rule in its own code, so both profiles behave identically. That is tested on every engine. Choose `guardless` when your platform restricts constraints or when you run online schema-change tools that dislike foreign keys.

:::caution
A database keeps the profile it was first migrated with. Switching profiles later is a deliberate schema change, not a config flip.
:::

## Upgrades

Released migration steps never change. A new version of pimacore adds new steps, so upgrading is: install the new version, then run `migrate()`.
