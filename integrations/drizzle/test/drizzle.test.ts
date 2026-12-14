import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type Ctx, type DialectKind, ErpError, Money } from '@pimacore/core'
import { type DrizzleLikeDatabase, drizzleExecutor, toDrizzleSql } from '@pimacore/storage/drizzle'
import { engineUrls, openMysql, openPostgres } from '@pimacore/test-kit'
import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3'
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { createPool } from 'mysql2/promise'
import pg from 'pg'
import { approvals, createErp, documents, ledger, parties, payments, settings } from 'pimacore'
import { describe, expect, it } from 'vitest'

/**
 * PimaCore inside a real Drizzle application: a host write and PimaCore
 * writes in one `db.transaction`, rollback of both together, and a refused
 * command that leaves the transaction usable.
 */

interface Drizzle extends DrizzleLikeDatabase {
  transaction<T>(work: (tx: DrizzleLikeDatabase) => Promise<T>): Promise<T>
}

interface Setup {
  readonly db: Drizzle
  readonly dialect: DialectKind
  readonly close: () => Promise<void>
}

const ctx: Ctx = {
  tenantId: 't_drizzle',
  actor: { id: 'u_clerk', type: 'user' },
  permissions: new Set([
    'ledger.read',
    'ledger.post',
    'ledger.account.write',
    'ledger.period.write',
    'parties.read',
    'parties.write',
    'documents.read',
    'documents.write',
    'documents.post',
    'documents.void',
    'payments.read',
    'payments.write',
    'payments.allocate',
    'settings.read',
    'settings.write',
    'approvals.read',
    'approvals.write',
    'audit.read',
    'audit.verify',
    'fields.read',
  ]),
}

const HOST_TABLE =
  'create table host_order (id varchar(64) primary key, tenant_id varchar(64) not null, reference varchar(191) not null)'

async function insertOrder(tx: DrizzleLikeDatabase, dialect: DialectKind, id: string) {
  await drizzleExecutor(tx, dialect).execute(
    dialect === 'postgres'
      ? 'insert into host_order (id, tenant_id, reference) values ($1, $2, $3)'
      : 'insert into host_order (id, tenant_id, reference) values (?, ?, ?)',
    [id, ctx.tenantId, `order ${id}`],
  )
}

async function exercise({ db, dialect, close }: Setup): Promise<void> {
  try {
    const host = drizzleExecutor(db, dialect)
    await host.execute(HOST_TABLE)
    const erp = await createErp({
      db: host,
      modules: [ledger(), parties(), settings(), approvals(), documents(), payments()],
    })
    expect((await erp.migrate()).applied.length).toBeGreaterThan(0)

    const account = (code: string, name: string, type: 'asset' | 'income') =>
      erp.ledger.createAccount(ctx, {
        code,
        name,
        type,
        normalBalance: type === 'asset' ? 'debit' : 'credit',
        currency: 'UGX',
      })
    const bank = await account('1000', 'Bank', 'asset')
    const receivable = await account('1200', 'Receivables', 'asset')
    const tuition = await account('4000', 'Tuition', 'income')
    const suspense = await account('1900', 'Payment suspense', 'asset')
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    await erp.settings.set(ctx, 'payments.bank_account_id', bank.id)
    await erp.settings.set(ctx, 'payments.suspense_account_id', suspense.id)
    await erp.documents.createPostingRule(ctx, {
      documentType: 'invoice',
      legs: [
        { role: 'receivable', accountId: receivable.id, direction: 'debit' },
        { role: 'revenue', accountId: tuition.id, direction: 'credit' },
      ],
    })

    // 1. Host row and PimaCore writes commit together.
    const issued = await db.transaction(async (tx) => {
      await insertOrder(tx, dialect, 'ord_1')
      const core = erp.withTx(drizzleExecutor(tx, dialect))
      const student = await core.parties.create(ctx, {
        kind: 'person',
        displayName: 'Amina N.',
        roles: ['customer'],
      })
      const invoice = await core.documents.createDraft(ctx, 'invoice', {
        partyId: student.id,
        currency: 'UGX',
        occurredOn: '2026-02-01',
        idempotencyKey: 'inv-1',
        lines: [{ description: 'Tuition', quantity: '1', unitPrice: Money.of(1_500_000n, 'UGX') }],
      })
      await core.documents.post(ctx, invoice.id)

      // 2. A refused command rolls back to its savepoint; the transaction goes on.
      await expect(
        core.ledger.post(ctx, {
          occurredOn: '2026-02-01',
          currency: 'UGX',
          idempotencyKey: 'bad',
          lines: [
            { accountId: bank.id, amount: Money.of(5n, 'UGX') },
            { accountId: tuition.id, amount: Money.of(-4n, 'UGX') },
          ],
        }),
      ).rejects.toBeInstanceOf(ErpError)

      // 3. The same key again is a replay, told apart by the driver's own unique-violation error.
      const again = await core.documents.createDraft(ctx, 'invoice', {
        partyId: student.id,
        currency: 'UGX',
        occurredOn: '2026-02-01',
        idempotencyKey: 'inv-1',
        lines: [{ description: 'Tuition', quantity: '1', unitPrice: Money.of(1_500_000n, 'UGX') }],
      })
      expect(again.id).toBe(invoice.id)

      const payment = await core.payments.record(ctx, {
        partyId: student.id,
        direction: 'in',
        amount: Money.of(600_000n, 'UGX'),
        occurredOn: '2026-02-03',
        method: 'bank',
        idempotencyKey: 'pay-1',
      })
      await core.payments.allocate(ctx, payment.id, [
        { documentId: invoice.id, amount: Money.of(600_000n, 'UGX') },
      ])
      return invoice
    })

    expect((await erp.documents.get(ctx, issued.id)).status).toBe('partially_paid')
    const owed = await erp.ledger.balanceAsOf(ctx, receivable.id, '2026-12-31', 'UGX')
    expect(owed.amount).toBe('900000')

    // 4. A throw after PimaCore wrote rolls back the host row and PimaCore together.
    await expect(
      db.transaction(async (tx) => {
        await insertOrder(tx, dialect, 'ord_2')
        await erp.withTx(drizzleExecutor(tx, dialect)).parties.create(ctx, {
          kind: 'person',
          displayName: 'Rolled Back',
          roles: ['customer'],
        })
        throw new Error('host failure after PimaCore wrote')
      }),
    ).rejects.toThrow('host failure')

    const orders = await host.query<{ id: string }>('select id from host_order order by id')
    expect(orders.map((row) => row.id)).toEqual(['ord_1'])
    const people = await erp.parties.list(ctx, {})
    expect(people.map((party) => party.displayName)).toEqual(['Amina N.'])

    expect(await erp.verify(ctx)).toMatchObject({ valid: true })
    expect(await erp.audit.verify(ctx)).toMatchObject({ valid: true })
  } finally {
    await close()
  }
}

describe('Drizzle integration', () => {
  it('works on SQLite through better-sqlite3', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pimacore-drizzle-'))
    const client = new Database(path.join(dir, 'app.db'))
    client.defaultSafeIntegers(true)
    const db = drizzleSqlite({ client })
    // Drizzle's better-sqlite3 transactions are synchronous; an async one is begin … commit.
    const transaction = async <T>(work: (tx: DrizzleLikeDatabase) => Promise<T>): Promise<T> => {
      db.run(sql`begin`)
      try {
        const result = await work(db)
        db.run(sql`commit`)
        return result
      } catch (error) {
        db.run(sql`rollback`)
        throw error
      }
    }
    await exercise({
      db: Object.assign(db, { transaction }) as unknown as Drizzle,
      dialect: 'sqlite',
      close: async () => {
        client.close()
        rmSync(dir, { recursive: true, force: true })
      },
    })
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'works on PostgreSQL through node-postgres',
    async () => {
      const url = engineUrls.postgres
      if (url === undefined) return
      const scratch = await openPostgres(url)
      const pool = new pg.Pool({
        connectionString: url,
        options: `-c search_path=${scratch.schema}`,
      })
      await exercise({
        db: drizzlePg({ client: pool }) as unknown as Drizzle,
        dialect: 'postgres',
        close: async () => {
          await pool.end()
          await scratch.close()
        },
      })
    },
    120_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'works on MySQL through mysql2',
    async () => {
      const url = engineUrls.mysql
      if (url === undefined) return
      const scratch = await openMysql(url)
      const parsed = new URL(url)
      const pool = createPool({
        host: parsed.hostname,
        port: Number(parsed.port || 3306),
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
        database: scratch.database,
        allowPublicKeyRetrieval: true,
      })
      await exercise({
        db: drizzleMysql({ client: pool }) as unknown as Drizzle,
        dialect: 'mysql',
        close: async () => {
          await pool.end()
          await scratch.close()
        },
      })
    },
    120_000,
  )
})

describe('toDrizzleSql', () => {
  // Drizzle's PostgreSQL dialect numbers bound parameters $1, $2, … in the order they appear.
  const render = (text: string, params: readonly unknown[], dialect: DialectKind) => {
    const query = new PgDialect().sqlToQuery(toDrizzleSql(text, params, dialect))
    return { sql: query.sql, params: query.params }
  }

  it('binds placeholders in order and leaves quoted text alone', () => {
    expect(render('select ? as a, \'?\' as b, "x?" from t where c = ?', [1, 2], 'sqlite')).toEqual({
      sql: 'select $1 as a, \'?\' as b, "x?" from t where c = $2',
      params: [1, 2],
    })
    expect(render('select $2, $1, $2', ['a', 'b'], 'postgres')).toEqual({
      sql: 'select $1, $2, $3',
      params: ['b', 'a', 'b'],
    })
  })

  it('refuses a placeholder with no parameter', () => {
    expect(() => render('select ?', [], 'mysql')).toThrow(ErpError)
    expect(() => render('select $2', ['a'], 'postgres')).toThrow(ErpError)
  })

  it('refuses a handle that does not match the dialect', () => {
    const pgLike = { execute: async () => ({ rows: [] }) }
    expect(() => drizzleExecutor(pgLike, 'sqlite')).toThrow(ErpError)
  })
})
