// snippet:start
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
// snippet:end

it('creates and lists a customer, and reports a failure with its code', () => {
  expect(customers.map((party) => party.id)).toEqual([customer.id])
  expect(isErpError(failure) && failure.code).toBe('NOT_FOUND')
})
