import { audit } from '@pimacore/audit'
import { createClient } from '@pimacore/client'
import { type Ctx, Money, systemActor } from '@pimacore/core'
import { createHttpHandler } from '@pimacore/http'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { MutationObserver, QueryClient } from '@tanstack/query-core'
import type { PimaCoreOperations } from 'pimacore'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { operationKey, operationMutation, operationQuery, pimacoreKey } from '../src/index'

async function setup() {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit(), parties(), ledger()] })
  let calls = 0
  const handler = createHttpHandler(erp, {
    transaction: (work) => db.inTransaction(work),
    context: (): Ctx => ({
      tenantId: 't_query',
      actor: systemActor,
      permissions: new Set(['parties.read', 'parties.write', 'ledger.read']),
    }),
  })
  const client = createClient<PimaCoreOperations>({
    baseUrl: 'http://localhost',
    fetch: async (input, init) => {
      calls += 1
      return handler(new Request(input, init))
    },
  })
  return { client, calls: () => calls }
}

describe('TanStack Query options', () => {
  it('fetches, caches and refetches after a command invalidates', async () => {
    const { client, calls } = await setup()
    const queries = new QueryClient()

    const list = operationQuery(client, 'parties.party.list')
    expect(await queries.fetchQuery(list)).toEqual([])
    await queries.fetchQuery({ ...list, staleTime: Number.POSITIVE_INFINITY })
    expect(calls()).toBe(1)

    const create = new MutationObserver(queries, {
      ...operationMutation(client, 'parties.party.create'),
      onSuccess: () => queries.invalidateQueries({ queryKey: pimacoreKey }),
    })
    const party = await create.mutate({ kind: 'person', displayName: 'Ada', roles: ['customer'] })
    expectTypeOf(party.displayName).toEqualTypeOf<string>()
    expect(queries.getQueryState(list.queryKey)?.isInvalidated).toBe(true)

    const fresh = await queries.fetchQuery(list)
    expect(fresh.map((entry) => entry.displayName)).toEqual(['Ada'])

    const one = await queries.fetchQuery(
      operationQuery(client, 'parties.party.get', { partyId: party.id }),
    )
    expect(one.id).toBe(party.id)
    queries.clear()
  })

  it('makes stable keys from inputs that hold Money and bigint', () => {
    const input = { amount: Money.of(1050n, 'USD'), count: 3n }
    expect(operationKey('x.y', input)).toEqual([
      'pimacore',
      'x.y',
      { amount: { amount: '1050', currency: 'USD' }, count: '3' },
    ])
    expect(operationKey('x.y')).toEqual(['pimacore', 'x.y', {}])
  })
})
