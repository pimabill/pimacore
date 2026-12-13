---
title: Typed client
description: Call a PimaCore HTTP API from the browser or another service, with operation names, inputs and results typed end to end.
---

`@pimacore/client` calls the [HTTP API](/pimacore/guides/http-api/) from a browser, a mobile app or another service. Names, inputs and results are typed from the operations themselves, so a renamed field shows up as a compile error, not a runtime surprise. It has no runtime dependencies beyond `@pimacore/core` and uses the platform's `fetch`.

```bash
pnpm add @pimacore/client
```

## Create a client

```ts
import { createClient } from '@pimacore/client'
import type { PimaCoreOperations } from 'pimacore'

export const erp = createClient<PimaCoreOperations>({
  baseUrl: '/api/erp',
  headers: async () => ({ authorization: `Bearer ${await getToken()}` }),
})
```

`import type` brings in types only: nothing from the server packages ends up in your bundle.

`PimaCoreOperations` covers every built-in module. If you install only some modules, combine theirs, for example `LedgerOperations & PartiesOperations`. A pack that exports its own operation type joins the same way.

| Option | Purpose |
| --- | --- |
| `baseUrl` | Where the HTTP handler is mounted. A path for the same origin, or a full URL |
| `headers` | Sent with every request. A function is called per request, so tokens can refresh |
| `fetch` | The `fetch` to use. Defaults to the global one |
| `credentials` | Passed to `fetch`, e.g. `'include'` for cookie sessions on another origin |
| `currencies` | A `CurrencyRegistry` for currencies the server registered beyond ISO 4217 |

## Run operations

```ts
const customer = await erp.run('parties.party.create', {
  kind: 'organisation',
  displayName: 'Acme Ltd',
  roles: ['customer'],
})

const sheet = await erp.run('ledger.report.balance_sheet', {
  asOf: '2026-12-31',
  currency: 'UGX',
})
```

Inputs with no required field can be left out: `erp.run('parties.party.list')`. Each call takes an optional last argument with an `AbortSignal` and extra headers for that request:

```ts
await erp.run('parties.party.list', {}, { signal: controller.signal })
```

Internal operations are not part of the type, and the server refuses them anyway.

## Values on the wire

Results are typed as they arrive:

- **Money** comes back as `Money`, rebuilt from its JSON form `{ "amount": "1050", "currency": "USD" }`. Arithmetic and formatting work as on the server.
- **Other whole numbers** that the server keeps as `bigint`, such as report totals in minor units, arrive as strings. Pass them to `BigInt()` when you need to calculate.
- **Dates** arrive as ISO strings.

Inputs accept `Money` directly; the client encodes it.

## Errors

A refused operation throws the server's `ErpError`, with the same `code`, `message`, `fix` and `retryable`. The HTTP status is in `details.status`.

```ts
import { isErpError } from '@pimacore/core'

try {
  await erp.run('documents.document.post', { documentId })
} catch (error) {
  if (isErpError(error) && error.code === 'APPROVAL_REQUIRED') {
    showApprovalPrompt()
  } else {
    throw error
  }
}
```

The client adds two codes of its own:

| Code | When |
| --- | --- |
| `NETWORK_ERROR` | `fetch` itself failed: offline, DNS, CORS. Retryable |
| `BAD_RESPONSE` | The response was not PimaCore JSON, e.g. a proxy error page. Retryable when the status is 5xx |

## List the operations

`erp.operations()` returns what the server exposes to this caller, with names, kinds, permissions and input schemas. Use it to build menus or check that the server has a module before showing its screens.
