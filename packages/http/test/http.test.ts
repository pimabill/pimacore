import { audit } from '@pimacore/audit'
import { type Ctx, ErpError, newId, systemActor } from '@pimacore/core'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import {
  bootErp,
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { validate } from '@readme/openapi-parser'
import { describe, expect, it } from 'vitest'
import { createHttpHandler, type HttpHandlerOptions } from '../src/index'

const ALL = [
  'ledger.read',
  'ledger.post',
  'ledger.account.write',
  'ledger.period.write',
  'parties.read',
  'parties.write',
]

/** Test authentication: the tenant and permissions come from headers. */
function contextFrom(request: Request): Ctx {
  const tenantId = request.headers.get('x-tenant')
  if (tenantId === null) throw new Error('no credentials')
  const permissions = request.headers.get('x-permissions')
  return {
    tenantId,
    actor: systemActor,
    permissions: new Set(permissions === null ? ALL : permissions.split(',').filter(Boolean)),
  }
}

/** The response envelope: `data` on success, `error` on failure. */
interface WireBody {
  readonly data: { readonly id: string } & Record<string, unknown>
  readonly error: { readonly code: string; readonly fix?: string; readonly retryable: boolean }
}

async function boot(db: TestDatabase, extra: Partial<HttpHandlerOptions> = {}) {
  const erp = await bootErp({ db, modules: [audit(), parties(), ledger()] })
  const handler = createHttpHandler(erp, {
    context: contextFrom,
    transaction: (work) => db.inTransaction(work),
    basePath: '/api/erp',
    ...extra,
  })
  const call = async (name: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await handler(
      new Request(`http://localhost/api/erp/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tenant': 't_http', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    )
    return { status: response.status, body: (await response.json()) as WireBody }
  }
  return { erp, handler, call }
}

async function exercise(db: TestDatabase): Promise<void> {
  try {
    const { call } = await boot(db)

    const cash = await call('ledger.account.create', {
      code: '1100',
      name: 'Cash',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'UGX',
    })
    expect(cash.status).toBe(200)
    const sales = await call('ledger.account.create', {
      code: '4000',
      name: 'Sales',
      type: 'income',
      normalBalance: 'credit',
      currency: 'UGX',
    })
    expect(
      (await call('ledger.period.create', { startsOn: '2026-01-01', endsOn: '2026-01-31' })).status,
    ).toBe(200)

    // Money travels as { amount: "<minor units>", currency }.
    const posted = await call('ledger.journal.post', {
      occurredOn: '2026-01-10',
      currency: 'UGX',
      idempotencyKey: 'sale-1',
      lines: [
        { accountId: cash.body.data.id, amount: { amount: '250000', currency: 'UGX' } },
        { accountId: sales.body.data.id, amount: { amount: '-250000', currency: 'UGX' } },
      ],
    })
    expect(posted.status).toBe(200)

    const balance = await call('ledger.balance.get', {
      accountId: cash.body.data.id,
      asOf: '2026-01-31',
    })
    expect(balance.status).toBe(200)
    expect(balance.body.data).toMatchObject({ amount: '250000', currency: 'UGX' })

    // A business rule refusing the operation: 422 with the stable code.
    const unbalanced = await call('ledger.journal.post', {
      occurredOn: '2026-01-11',
      currency: 'UGX',
      idempotencyKey: 'sale-2',
      lines: [
        { accountId: cash.body.data.id, amount: { amount: '100', currency: 'UGX' } },
        { accountId: sales.body.data.id, amount: { amount: '-90', currency: 'UGX' } },
      ],
    })
    expect(unbalanced.status).toBe(422)
    expect(unbalanced.body.error.code).toBe('JOURNAL_UNBALANCED')
    expect(typeof unbalanced.body.error.fix).toBe('string')

    // A failed command rolled back: nothing from it is visible.
    const trial = await call('ledger.trial_balance.get', { asOf: '2026-01-31' })
    expect(trial.body.data).toHaveLength(2)
  } finally {
    await db.close()
  }
}

describe('http handler', () => {
  it('runs commands and queries end to end on SQLite', async () => {
    await exercise(openSqlite())
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'does the same on PostgreSQL',
    async () => {
      if (engineUrls.postgres !== undefined) await exercise(await openPostgres(engineUrls.postgres))
    },
    60_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'does the same on MySQL',
    async () => {
      if (engineUrls.mysql !== undefined) await exercise(await openMysql(engineUrls.mysql))
    },
    60_000,
  )

  it('maps validation, permission, lookup and authentication failures to statuses', async () => {
    const { call, handler } = await boot(openSqlite())

    const invalid = await call('parties.party.create', { kind: 'robot', displayName: 'X' })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error.code).toBe('INVALID_INPUT')

    const forbidden = await call(
      'parties.party.create',
      { kind: 'person', displayName: 'Ada' },
      { 'x-permissions': 'parties.read' },
    )
    expect(forbidden.status).toBe(403)

    const missing = await call('parties.party.get', { partyId: newId(Date.now()) })
    expect(missing.status).toBe(404)

    const unknown = await call('parties.party.explode', {})
    expect(unknown.status).toBe(404)

    // Internal operations are not reachable over HTTP.
    const internal = await call('ledger.period.lock_for', {})
    expect(internal.status).toBe(404)

    const anonymous = await handler(
      new Request('http://localhost/api/erp/parties.party.list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    expect(anonymous.status).toBe(401)
    expect(((await anonymous.json()) as { error: { code: string } }).error.code).toBe(
      'UNAUTHENTICATED',
    )
  })

  it('refuses bad requests before running anything', async () => {
    const { call, handler } = await boot(openSqlite(), { maxBodyBytes: 64 })

    expect((await call('parties.party.list', '{not json')).status).toBe(400)
    expect((await call('parties.party.list', { pad: 'x'.repeat(100) })).status).toBe(413)

    const get = await handler(new Request('http://localhost/api/erp/parties.party.list'))
    expect(get.status).toBe(405)
    expect(get.headers.get('allow')).toBe('POST')

    const text = await handler(
      new Request('http://localhost/api/erp/parties.party.list', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-tenant': 't_http' },
        body: '{}',
      }),
    )
    expect(text.status).toBe(415)

    const outside = await handler(
      new Request('http://localhost/other/parties.party.list', { method: 'POST' }),
    )
    expect(outside.status).toBe(404)
  })

  it('retries a command that fails with a retryable error, then gives up', async () => {
    const db = openSqlite()
    let attempts = 0
    const { call } = await boot(db, {
      retries: 2,
      transaction: async () => {
        attempts += 1
        throw new ErpError({ code: 'RETRYABLE_CONFLICT', message: 'lost a race', retryable: true })
      },
    })
    const result = await call('parties.party.create', { kind: 'person', displayName: 'Ada' })
    expect(result.status).toBe(409)
    expect(result.body.error.retryable).toBe(true)
    expect(attempts).toBe(3)
  })

  it('hides unexpected errors behind a generic 500 and reports them', async () => {
    const seen: unknown[] = []
    const { call } = await boot(openSqlite(), {
      transaction: async () => {
        throw new Error('connection reset by peer at 10.0.0.4')
      },
      onError: (error) => seen.push(error),
    })
    const result = await call('parties.party.create', { kind: 'person', displayName: 'Ada' })
    expect(result.status).toBe(500)
    expect(result.body.error.code).toBe('INTERNAL')
    expect(JSON.stringify(result.body)).not.toContain('10.0.0.4')
    expect(seen).toHaveLength(1)
  })

  it('lists exposed operations and serves a valid OpenAPI 3.1 document', async () => {
    const { handler } = await boot(openSqlite(), {
      operations: (operation) => operation.module !== 'audit',
      openapi: {
        title: 'Example API',
        version: '1.2.3',
        servers: [{ url: 'https://api.example.com/api/erp' }],
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      },
    })

    const listed = await handler(new Request('http://localhost/api/erp/operations'))
    const { operations } = (await listed.json()) as {
      operations: { name: string; internal?: boolean }[]
    }
    const names = operations.map((operation) => operation.name)
    expect(names).toContain('parties.party.create')
    expect(names).not.toContain('ledger.period.lock_for')
    expect(names.some((name) => name.startsWith('audit.'))).toBe(false)

    const response = await handler(new Request('http://localhost/api/erp/openapi.json'))
    expect(response.status).toBe(200)
    const document = (await response.json()) as {
      openapi: string
      info: { title: string }
      paths: Record<string, { post: { operationId: string; security?: unknown } }>
    }
    expect(document.openapi).toBe('3.1.0')
    expect(document.info.title).toBe('Example API')
    expect(Object.keys(document.paths).sort()).toEqual(names.map((name) => `/${name}`).sort())
    expect(document.paths['/parties.party.create']?.post.operationId).toBe('partiesPartyCreate')
    expect(document.paths['/parties.party.create']?.post.security).toEqual([{ bearer: [] }])

    const result = await validate(structuredClone(document) as never)
    expect(result.valid ? [] : result.errors).toEqual([])
  })
})
