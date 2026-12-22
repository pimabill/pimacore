// snippet:start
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
// snippet:end

it('answers with the new party', () => {
  expect(response.status).toBe(200)
  expect(body.data.id).toBeTypeOf('string')
})
