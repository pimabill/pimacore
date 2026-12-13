---
title: HTTP API
description: Expose every PimaCore operation over HTTP, with an OpenAPI 3.1 document, in any framework.
---

`@pimacore/http` turns your `erp` into an HTTP API. It is one function that takes a web-standard `Request` and returns a `Response`, so it mounts in Hono, Next.js, Bun, Deno, Cloudflare Workers, Express (through an adapter) or plain Node.

```bash
pnpm add @pimacore/http
```

## Create the handler

```ts
import { createHttpHandler } from '@pimacore/http'

const handler = createHttpHandler(erp, {
  basePath: '/api/erp',
  // Authenticate the request and return its context.
  context: async (request) => {
    const session = await auth(request) // your own authentication
    return {
      tenantId: session.organisationId,
      actor: { id: session.userId, type: 'user' },
      permissions: new Set(session.permissions),
    }
  },
  // Run each command in a transaction your application owns.
  transaction: (work) =>
    withTransaction(pool, (client) => work(pgExecutor(client))),
})
```

`withTransaction` is your own helper: begin, run the callback, commit, or roll back if it throws. Commands run inside it, so all of a command's writes commit together or not at all. Queries run without a transaction.

### Mount it

```ts
// Hono
app.all('/api/erp/*', (c) => handler(c.req.raw))

// Next.js (app/api/erp/[...path]/route.ts)
export { handler as GET, handler as POST }

// Bun
Bun.serve({ fetch: handler })
```

## Routes

| Route | What it does |
| --- | --- |
| `POST {basePath}/{operation}` | Runs the operation. The body is its JSON input. |
| `GET {basePath}/operations` | Lists the exposed operations with their input schemas. |
| `GET {basePath}/openapi.json` | An OpenAPI 3.1 document for the exposed operations. |

Operation names are the ones `erp.describe()` lists, such as `parties.party.create` or `documents.document.post`. Internal operations are never exposed. To expose fewer, pass `operations: (operation) => operation.module !== 'audit'`.

```bash
curl -X POST https://example.com/api/erp/ledger.balance.get \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer …' \
  -d '{"accountId":"01J…","asOf":"2026-01-31"}'
```

## Responses

A success is `200` with `{ "data": … }`. Money is `{ "amount": "<minor units>", "currency": "UGX" }`, with the amount as a string. Send money in the same form.

A failure carries the same error as the library, under `error`:

```json
{
  "error": {
    "code": "PERIOD_CLOSED",
    "message": "Period 2026-01-01 to 2026-01-31 is closed; cannot post on 2026-01-15.",
    "fix": "Post into an open period, or reopen the closed period with the ledger.period.reopen permission.",
    "retryable": false
  }
}
```

Branch on `error.code`. The status groups the codes:

| Status | Codes |
| --- | --- |
| 400 | `INVALID_INPUT`, including a body that is not JSON |
| 401 | `UNAUTHENTICATED`: `context` threw something other than an `ErpError` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND`, or an operation that is not exposed |
| 409 | `CONFLICT`, `IDEMPOTENCY_CONFLICT`, `RETRYABLE_CONFLICT`, `APPROVAL_REQUIRED` |
| 413, 415, 405 | Body too large, not JSON, wrong method |
| 422 | Business rules: `PERIOD_CLOSED`, `JOURNAL_UNBALANCED`, `ACCOUNT_NOT_POSTABLE`, `CURRENCY_UNKNOWN`, `NEGATIVE_BALANCE`, and codes defined by packs |
| 500 | `INTERNAL`: an unexpected error. The response never includes its message; pass `onError` to log it. |

A command that fails with a retryable error is retried in a fresh transaction, twice by default (`retries`). Retry a `409` with `retryable: true` yourself only after those retries are spent.

## Options

| Option | Default | |
| --- | --- | --- |
| `context` | required | Builds the request context. Throw an `ErpError` to choose the response. |
| `transaction` | required | Runs a command inside your transaction. |
| `basePath` | none | The path the handler is mounted at. |
| `operations` | all public | Filter for the exposed operations. |
| `retries` | `2` | Retries of a command after a retryable error. |
| `maxBodyBytes` | 1 MiB | Larger bodies get `413`. |
| `openapi` | | `title`, `version`, `description`, `servers` and `securitySchemes` for the document. |
| `onError` | | Called with every error answered with a 5xx status. |

CORS, rate limiting and request logging belong to your framework's middleware.

## Call it from TypeScript

[`@pimacore/client`](/pimacore/guides/client/) calls this API with operation names, inputs and results typed, `Money` rebuilt, and errors thrown as `ErpError`.
