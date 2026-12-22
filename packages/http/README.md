# @pimacore/http

Every public PimaCore operation over HTTP, on web-standard `Request` and `Response`, with an OpenAPI 3.1 document.

## Install

```bash
pnpm add pimacore @pimacore/http
```

`@pimacore/http` takes the `erp` that `createErp` from `pimacore` builds, so an app installs both. There is no server framework in it: the handler mounts in Hono, Next.js, Bun, Deno, Cloudflare Workers, Express through an adapter, or plain Node.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { createHttpHandler } from '@pimacore/http'
import { createErp, ctx, nodeSqliteExecutor, nodeSqliteTransactions, parties } from 'pimacore'
import { expect, it } from 'vitest'

const sqlite = new DatabaseSync(':memory:')
const erp = await createErp({
  db: nodeSqliteExecutor(sqlite),
  modules: [parties()],
})
await erp.migrate()

const transactions = nodeSqliteTransactions(sqlite)
const handler = createHttpHandler(erp, {
  basePath: '/api/erp',
  // Authenticate the request here and return who is calling.
  context: (request) => {
    if (request.headers.get('authorization') !== 'Bearer demo-token') {
      throw new Error('unauthenticated')
    }
    return ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions })
  },
  // Run each command in a transaction your application owns.
  transaction: (work) => transactions.transaction(work),
})

// Mount `handler` in Hono, Next.js, Bun, Deno or Workers. Here we call it directly.
const response = await handler(
  new Request('http://localhost/api/erp/parties.party.create', {
    method: 'POST',
    headers: { authorization: 'Bearer demo-token', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'organisation', displayName: 'Acme Ltd', roles: ['customer'] }),
  }),
)
const body = (await response.json()) as { data: { id: string } }
```

## What it does

- **`createHttpHandler`**: returns `(request: Request) => Promise<Response>`.
- **Routes**: `POST {basePath}/{operation}` runs an operation with its JSON body. `GET {basePath}/operations` lists the exposed operations with their input schemas. `GET {basePath}/openapi.json` returns the OpenAPI document.
- **Your authentication**: `context` builds the tenant, actor and permissions for each request. Throw an `ErpError` to choose the response; any other error answers 401.
- **Your transaction**: `transaction` runs each command in a transaction you own, and queries run without one. A command that fails with a retryable error is retried in a fresh transaction, twice by default.
- **Errors**: a failure is the library's own error, `{ error: { code, message, fix, retryable } }`, with a status chosen from the code.
- **Exposure**: internal operations are never exposed. Pass `operations` to expose fewer. Request bodies are limited to 1 MiB by default.
- **Money on the wire**: `{ "amount": "<minor units>", "currency": "UGX" }`, with the amount as a string.

## Works with

`pimacore` supplies the `erp`. `@pimacore/client` calls this API with typed operations. CORS, rate limiting and logging belong to your framework's middleware.

## Links

- [HTTP API guide](https://core.pimabill.com/guides/http-api/)
- [API reference](https://core.pimabill.com/reference/api/http/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/http)
- Licence: Apache-2.0
