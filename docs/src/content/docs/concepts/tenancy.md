---
title: Tenancy
description: Shared tables, schema-per-tenant or database-per-tenant, with the same code.
---

Every PimaCore table carries a `tenant_id`, and every query is scoped to the tenant in the request context. A query that would cross tenants cannot be built.

## Default: shared tables

With no extra configuration, every tenant lives in the default database and is separated by `tenant_id`:

```ts
const erp = await createErp({ db: pgExecutor(pool), modules })
await erp.ledger.post(ctx({ actor, tenantId: 't_acme', permissions }), input)
```

## Single tenant

For a deployment that serves one tenant, use `singleTenant`. Requests for any other tenant are refused, and the `tenant_id` is still stored, so moving to shared or dedicated placement later needs no schema change.

```ts
import { singleTenant } from 'pimacore'

const erp = await createErp({ db, modules, tenancy: singleTenant(db, 't_acme') })
```

## In a schema of their own

To keep PimaCore's tables apart from your application's (for example, out of reach of `prisma migrate` or `drizzle-kit push`), put them in a named schema: a PostgreSQL schema, a MySQL database on the same server, or an attached SQLite database. Statements are schema-qualified, so PimaCore still writes inside your transaction.

```ts
import { createErp, inSchema } from 'pimacore'

await client.query('create schema if not exists pimacore')
const erp = await createErp({ db, modules, tenancy: inSchema(db, 'pimacore') })
await erp.migrate('pimacore')
```

Tenants still share the tables, separated by `tenant_id`.

## Your own placement

Implement a `TenantRouter` to place tenants however you like. Placement is data on the tenant record, so a mixed fleet works:

```ts
import type { TenantRouter } from 'pimacore'

const tenancy: TenantRouter = {
  async resolve(ctx) {
    const tenant = await directory.get(ctx.tenantId)
    switch (tenant.placement) {
      case 'shared':   return { tenantId: tenant.id, executor: sharedDb }
      case 'schema':   return { tenantId: tenant.id, executor: sharedDb, schema: tenant.schema }
      case 'database': return { tenantId: tenant.id, executor: databases.get(tenant.id) }
    }
  },
  async *list() {
    yield* directory.all()
  },
}
```

With schema placement, every statement is schema-qualified; PimaCore never relies on `search_path`. A router that returns a different tenant than the one requested is refused.

## Isolation guarantees

- No query returns another tenant's rows.
- Idempotency keys, document numbers and sequences are per tenant.
- Audit trails are verified per tenant.
