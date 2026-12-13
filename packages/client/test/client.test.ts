import { audit } from '@pimacore/audit'
import {
  type Ctx,
  CurrencyRegistry,
  ErpError,
  isErpError,
  Money,
  systemActor,
} from '@pimacore/core'
import { createHttpHandler } from '@pimacore/http'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import type { PimaCoreOperations } from 'pimacore'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { createClient, revive } from '../src/index'

const PERMISSIONS = [
  'ledger.read',
  'ledger.post',
  'ledger.account.write',
  'ledger.period.write',
  'parties.read',
  'parties.write',
]

/** A server in-process: the real HTTP handler behind a fetch function. */
async function server() {
  const db = openSqlite()
  const erp = await bootErp({ db, modules: [audit(), parties(), ledger()] })
  const seen: Request[] = []
  const handler = createHttpHandler(erp, {
    basePath: '/api/erp',
    transaction: (work) => db.inTransaction(work),
    context: (request): Ctx => {
      const token = request.headers.get('authorization')
      if (token !== 'Bearer good') throw new Error('unauthenticated')
      return { tenantId: 't_client', actor: systemActor, permissions: new Set(PERMISSIONS) }
    },
  })
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    seen.push(request)
    return handler(request)
  }
  return { fetch, seen }
}

describe('createClient', () => {
  it('runs typed commands and queries and returns Money as Money', async () => {
    const { fetch, seen } = await server()
    let token = 'good'
    const client = createClient<PimaCoreOperations>({
      baseUrl: 'http://localhost/api/erp/',
      fetch,
      headers: () => ({ authorization: `Bearer ${token}` }),
    })

    const cash = await client.run('ledger.account.create', {
      code: '1000',
      name: 'Cash',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'UGX',
    })
    expectTypeOf(cash.id).toEqualTypeOf<string>()
    const sales = await client.run('ledger.account.create', {
      code: '4000',
      name: 'Sales',
      type: 'income',
      normalBalance: 'credit',
      currency: 'UGX',
    })
    await client.run('ledger.period.create', { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    const posted = await client.run('ledger.journal.post', {
      occurredOn: '2026-03-01',
      currency: 'UGX',
      idempotencyKey: 'sale-1',
      lines: [
        { accountId: cash.id, amount: Money.of(75_000n, 'UGX') },
        { accountId: sales.id, amount: Money.of(-75_000n, 'UGX') },
      ],
    })
    expect(posted.replayed).toBe(false)

    const lines = await client.run('ledger.journal.lines', { journalId: posted.journal.id })
    expect(lines[0]?.amount).toBeInstanceOf(Money)
    expect(lines.map((line) => line.amount.amount)).toEqual([75_000n, -75_000n])

    const sheet = await client.run('ledger.report.balance_sheet', {
      asOf: '2026-12-31',
      currency: 'UGX',
    })
    expectTypeOf(sheet.balanced).toEqualTypeOf<boolean>()
    expect(sheet).toMatchObject({ balanced: true, currentEarnings: '75000' })

    // Inputs with nothing required can be omitted.
    expect(await client.run('parties.party.list')).toEqual([])
    expect(seen.at(-1)?.headers.get('authorization')).toBe('Bearer good')

    // Headers are read per request.
    token = 'stale'
    await expect(client.run('parties.party.list')).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    })
  })

  it('throws the server error as an ErpError with its code, fix and status', async () => {
    const { fetch } = await server()
    const client = createClient<PimaCoreOperations>({
      baseUrl: 'http://localhost/api/erp',
      fetch,
      headers: { authorization: 'Bearer good' },
    })
    const error = await client
      .run('parties.party.create', { kind: 'person', displayName: '', roles: ['customer'] })
      .catch((caught: unknown) => caught)
    expect(isErpError(error)).toBe(true)
    expect(error).toMatchObject({
      code: 'INVALID_INPUT',
      retryable: false,
      details: { status: 400 },
    })
    expect(typeof (error as ErpError).fix).toBe('string')
  })

  it('lists the operations the server exposes', async () => {
    const { fetch } = await server()
    const client = createClient<PimaCoreOperations>({
      baseUrl: 'http://localhost/api/erp',
      fetch,
      headers: { authorization: 'Bearer good' },
    })
    const names = (await client.operations()).map((operation) => operation.name)
    expect(names).toContain('ledger.report.profit_and_loss')
    expect(names).not.toContain('ledger.period.lock_for')
  })

  it('reports network failures and foreign responses with their own codes', async () => {
    const offline = createClient<PimaCoreOperations>({
      baseUrl: 'http://localhost/api/erp',
      fetch: async () => {
        throw new TypeError('fetch failed')
      },
    })
    await expect(offline.run('parties.party.list')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true,
    })

    const proxy = createClient<PimaCoreOperations>({
      baseUrl: 'http://localhost/api/erp',
      fetch: async () => new Response('<html>Bad gateway</html>', { status: 502 }),
    })
    await expect(proxy.run('parties.party.list')).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      retryable: true,
      details: { status: 502 },
    })

    const aborted = new AbortController()
    aborted.abort()
    const real = await server()
    const client = createClient<PimaCoreOperations>({
      baseUrl: 'http://localhost/api/erp',
      fetch: real.fetch,
    })
    await expect(client.run('parties.party.list', {}, { signal: aborted.signal })).rejects.toThrow()
  })

  it('keeps types honest at compile time', () => {
    const client = createClient<PimaCoreOperations>({
      baseUrl: '/api/erp',
      fetch: async () => new Response(),
    })
    // Never called: these lines only have to compile, or fail to.
    const unused = () => {
      // @ts-expect-error internal operations are not part of the client
      void client.run('ledger.period.lock_for', { occurredOn: '2026-01-01' })
      // @ts-expect-error a required field is missing
      void client.run('ledger.report.balance_sheet', { asOf: '2026-01-31' })
    }
    expectTypeOf(unused).toBeFunction()
  })

  it('revives Money everywhere, and needs currencies the registry lacks', () => {
    const revived = revive(
      { a: [{ total: { amount: '1050', currency: 'USD' } }], plain: { amount: '1' } },
      undefined,
    ) as {
      a: { total: Money }[]
      plain: { amount: string }
    }
    expect(revived.a[0]?.total.toDecimalString()).toBe('10.50')
    expect(revived.plain).toEqual({ amount: '1' })

    expect(() => revive({ amount: '5', currency: 'PTS' }, undefined)).toThrow(ErpError)
    const custom = new CurrencyRegistry([{ code: 'PTS', exponent: 0 }])
    expect((revive({ amount: '5', currency: 'PTS' }, custom) as Money).currency).toBe('PTS')
  })
})
