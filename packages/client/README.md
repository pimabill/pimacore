# @pimacore/client

A typed client for the PimaCore HTTP API, for browsers, mobile apps and other services. Names, inputs and results are typed end to end.

## Install

```bash
pnpm add @pimacore/client
```

The client has no server dependencies and uses the platform's `fetch`. Import the operation types from `pimacore` with `import type`, so nothing from the server ends up in your bundle. To run the example below, which starts a server in the same process, also install `pimacore` and `@pimacore/http`.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { createClient } from '@pimacore/client'
import { createHttpHandler } from '@pimacore/http'
import {
  createErp,
  ctx,
  isErpError,
  nodeSqliteExecutor,
  nodeSqliteTransactions,
  type PimaCoreOperations,
  parties,
} from 'pimacore'
import { expect, it } from 'vitest'

// A server in the same process, so this runs as it stands.
const sqlite = new DatabaseSync(':memory:')
const erp = await createErp({ db: nodeSqliteExecutor(sqlite), modules: [parties()] })
await erp.migrate()
const transactions = nodeSqliteTransactions(sqlite)
const handler = createHttpHandler(erp, {
  basePath: '/api/erp',
  context: () => ctx({ actor: { id: 'u_1', type: 'user' }, permissions: erp.permissions }),
  transaction: (work) => transactions.transaction(work),
})

// In your app, drop `fetch` and point `baseUrl` at your server.
const client = createClient<PimaCoreOperations>({
  baseUrl: 'http://localhost/api/erp',
  fetch: (input, init) => handler(new Request(input, init)),
})

const customer = await client.run('parties.party.create', {
  kind: 'organisation',
  displayName: 'Acme Ltd',
  roles: ['customer'],
})
const customers = await client.run('parties.party.list', { role: 'customer' })

// Failures arrive as the same ErpError the library throws.
const failure = await client
  .run('parties.party.get', { partyId: 'missing' })
  .catch((e: unknown) => e)
```

## What it does

- **`createClient`**: takes a `baseUrl` and returns a client with a typed `run(name, input)`. Operation names, inputs and results come from the type you give it. `PimaCoreOperations` covers every built-in module; combine the types of the modules you use, and your own packs', with `&`.
- **Values rebuilt**: `Money` arrives as `Money`, not as a wire object.
- **Errors**: a failed call throws the same `ErpError`, with its `code`, `fix` and `retryable`.
- **Options**: `headers` (a function is called per request, so tokens can refresh), `fetch`, `credentials` and a `currencies` registry. Each call takes an optional `AbortSignal`.
- **Query options**: pair it with `@pimacore/ui-core` to fetch with TanStack Query.

## Works with

Talks to a server built with `@pimacore/http`. `@pimacore/ui-core` and the shadcn components use it for their data.

## Links

- [Typed client guide](https://core.pimabill.com/guides/client/)
- [API reference](https://core.pimabill.com/reference/api/client/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/client)
- Licence: Apache-2.0
