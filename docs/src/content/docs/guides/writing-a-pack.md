---
title: Writing a pack
description: Add your own module with schema, commands, internal APIs and tests.
---

A pack is a module manifest. The core, first-party modules and community packs all use the same contract.

## 1. The manifest

```ts
import { defineModule, provide, token } from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import { createWidget } from './commands'
import { myTable } from './schema'

export interface MypackInternal { /* what other modules may call, without permission checks */ }
export const mypackToken = token<MypackInternal>('mypack')

export function mypack() {
  return defineModule({
    id: 'mypack',
    version: '0.1.0',
    deps: {},                               // tokens of other modules' internal APIs this pack calls
    provides: [provide(mypackToken, createMypackInternal)],
    tables: [{ name: 'my_table', tenantScoped: true }],
    migrations: tableMigrations(myTable),   // append-only, see §2
    commands: [createWidget],
    queries: [],
    services: { mypack: createMypackService },
    emits: ['mypack.widget_created'],
    permissions: ['mypack.read', 'mypack.write'],
  })
}
```

- `id` is unique across installed modules. Service names become properties on the `Erp` handle, so they must not collide with core's (`migrate`, `withTx`, `describe`, `verify`, …).
- Every permission an operation names must be declared here. Operation names are unique across installed modules. Both are checked when the `Erp` is created.
- There is no `guards` option. The profile (`config.profile`: `full` | `guardless`) is applied when migrations run.

## 2. Schema with the portable DSL

Define tables once with `table`/`col` from `@pimacore/storage`. `tableMigrations` returns steps that compile per engine and profile at migrate time (types, keys, indexes; checks and foreign keys only under `full`). Tenant tables always lead with `tenant_id` and a `(tenant_id, id)` primary key. Global reference data opts out with `tenantScoped(false)`.

Migration steps are **append-only** once released. The runner checksums every applied step and fails loudly on drift. To change schema, add a step; never edit a shipped one. Each step is exactly one statement and must be resumable on MySQL, where DDL auto-commits. Freeze seed data in the step that introduces it.

Write custom steps with `compile(kind, { guards, schema })` rather than a fixed `up` string, and qualify every table with `schema` when it is set. A host can migrate PimaCore into a named schema, and the runner refuses raw SQL steps there because they cannot be placed. A step whose objects disappear with another step's rollback (an index with its table) sets `droppedWith` to that step's id.

To add a column to a table you have already released, leave its definition as it is and append `addColumnMigration('my_table', col.text('notes').build())`. The column must be nullable or have a default, so rows already there stay valid.

## 3. Commands and queries

Every state change is a command, run by the kernel pipeline: permission → input validation → handler → audit → events, all inside one savepoint.

```ts
import { defineCommand, s } from '@pimacore/core'

export const createWidget = defineCommand({
  name: 'mypack.widget.create',
  permission: 'mypack.write',
  description: 'Create a widget.',
  input: s.object({ name: s.string({ min: 1, max: 120, trim: true }), price: s.money({ positive: true }) }),
  async handler(cx, input) {
    const scoped = await cx.runtime.resolveDb(cx.ctx)
    const number = await cx.runtime.sequences.next(cx.ctx, 'mypack.widget') // gapless, per tenant
    // ... insert through kyselyFor + scopedTable ...
    cx.audit({ action: 'mypack.widget_created', entityType: 'widget', entityId: id, changes: { name: input.name } })
    cx.emit({ type: 'mypack.widget_created', aggregateType: 'widget', aggregateId: id, payload: { id } })
    return { id, number }
  },
})
```

- A command that records no audit entry fails. On a path that genuinely writes nothing, such as an idempotent replay, call `cx.unchanged(reason)` instead.
- If the handler throws, the savepoint rolls back the command's writes and the host transaction stays usable, on every engine.
- The input schema validates strictly, so unknown keys are rejected. It is also exported as JSON Schema by `erp.describe().operations`, for docs, forms and agents.
- Public entry points call `runtime.run(command, ctx, input)`. Other modules reach you through your internal API, which calls `runtime.runInternal(...)`: the same pipeline without the permission check, because authorization already happened at the caller's public entry point.
- Read dependencies with `useDeps(runtime, deps)` inside method bodies, never while a factory runs, so they bind to the caller's transaction.
- The built-in modules publish internal APIs you can depend on: `ledgerApi` (post, reverse, lock a period), `partiesApi`, `catalogApi`, `settingsApi`, `approvalsApi` and `documentsApi`. For example, a pack that posts journals declares `deps: { ledger: ledgerApi }`.
- Mark a command `internal: true` when it is only a step inside other modules' commands. It is then refused when called directly, and `describe()` flags it so generated APIs leave it out.
- When your command locks rows in other modules, follow the lock order: period, payment, document, approval request, then accounts sorted by id. `ledgerApi.lockPeriod(ctx, date)` takes the period lock first.
- Define a `<your-module>.verify` query that checks your data's invariants; `erp.verify()` runs it with the others.
- Queries go through Kysely (`kyselyFor` + `scopedTable`), which builds the tenant predicate in. Services have no raw-SQL path.
- Errors are `ErpError` with a stable `code` and a `fix`. Set `retryable: true` only when retrying the whole host transaction is the correct response.
- When a command locks rows owned by several modules, lock in this order to avoid deadlocks: period → payment → document → approval request → accounts sorted by id.

## 4. Tests

Boot a real `createErp` from `pimacore` on in-memory SQLite (`nodeSqliteExecutor(new DatabaseSync(':memory:'))`), call `erp.migrate()`, and drive your public API. Run the same suite with `config: { profile: 'guardless' }` too, so your invariants hold without database guards. Then run it against PostgreSQL and MySQL. For concurrency tests, open separate connections, start a transaction on each, and pass each one to `erp.withTx(executor)`. If your pack posts journals, run the `@pimacore/testing` vectors against your chart of accounts.
