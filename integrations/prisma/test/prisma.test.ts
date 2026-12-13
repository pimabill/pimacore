import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type Ctx, type DialectKind, ErpError, Money } from '@pimacore/core'
import { prismaExecutor } from '@pimacore/storage'
import { engineUrls, openMysql, openPostgres } from '@pimacore/test-kit'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { PrismaPg } from '@prisma/adapter-pg'
import {
  approvals,
  createErp,
  documents,
  inSchema,
  ledger,
  parties,
  payments,
  settings,
} from 'pimacore'
import { describe, expect, it } from 'vitest'
import { PrismaClient as MysqlClient } from '../generated/mysql/client'
import { PrismaClient as PostgresClient } from '../generated/postgres/client'
import { PrismaClient as SqliteClient } from '../generated/sqlite/client'

/**
 * PimaCore inside a real Prisma 7 application: migrations through Prisma,
 * a host write and PimaCore writes in one `prisma.$transaction`, rollback of
 * both together, and a refused command that leaves the transaction usable.
 */

type Prisma = PostgresClient | MysqlClient | SqliteClient

interface Setup {
  readonly prisma: Prisma
  readonly dialect: DialectKind
  readonly close: () => Promise<void>
  /** Keep PimaCore's tables in this schema (PostgreSQL) or database (MySQL). */
  readonly schema?: string
  /** Runs after the flow, before closing. */
  readonly check?: () => Promise<void>
}

const ctx: Ctx = {
  tenantId: 't_prisma',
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

const HOST_TABLE: Record<DialectKind, string> = {
  postgres:
    'create table host_order (id varchar(64) primary key, tenant_id varchar(64) not null, reference varchar(191) not null)',
  mysql:
    'create table host_order (id varchar(64) primary key, tenant_id varchar(64) not null, reference varchar(191) not null)',
  sqlite:
    'create table host_order (id text primary key, tenant_id text not null, reference text not null)',
}

function insertOrder(tx: Prisma, dialect: DialectKind, id: string, reference: string) {
  const sql =
    dialect === 'postgres'
      ? 'insert into host_order (id, tenant_id, reference) values ($1, $2, $3)'
      : 'insert into host_order (id, tenant_id, reference) values (?, ?, ?)'
  return tx.$executeRawUnsafe(sql, id, ctx.tenantId, reference)
}

/** Prisma's interactive transaction, typed once for all three clients. */
function transaction<T>(prisma: Prisma, work: (tx: Prisma) => Promise<T>): Promise<T> {
  return (prisma as PostgresClient).$transaction((tx) => work(tx as unknown as Prisma), {
    timeout: 30_000,
  })
}

async function exercise(setup: Setup): Promise<void> {
  const { prisma, dialect } = setup
  try {
    await prisma.$executeRawUnsafe(HOST_TABLE[dialect])
    const db = prismaExecutor(prisma, dialect)
    const { schema } = setup
    if (schema !== undefined) {
      await prisma.$executeRawUnsafe(
        dialect === 'postgres' ? `create schema "${schema}"` : `create database \`${schema}\``,
      )
    }
    const erp = await createErp({
      db,
      modules: [ledger(), parties(), settings(), approvals(), documents(), payments()],
      ...(schema === undefined ? {} : { tenancy: inSchema(db, schema) }),
    })
    expect((await erp.migrate(schema)).applied.length).toBeGreaterThan(0)

    // Setup outside any transaction: plain Prisma client.
    const bank = await erp.ledger.createAccount(ctx, {
      code: '1000',
      name: 'Bank',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'UGX',
    })
    const receivable = await erp.ledger.createAccount(ctx, {
      code: '1200',
      name: 'Receivables',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'UGX',
    })
    const tuition = await erp.ledger.createAccount(ctx, {
      code: '4000',
      name: 'Tuition',
      type: 'income',
      normalBalance: 'credit',
      currency: 'UGX',
    })
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    const suspense = await erp.ledger.createAccount(ctx, {
      code: '1900',
      name: 'Payment suspense',
      type: 'asset',
      normalBalance: 'debit',
      currency: 'UGX',
    })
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
    const issued = await transaction(prisma, async (tx) => {
      await insertOrder(tx, dialect, 'ord_1', 'Semester 1 fees')
      const core = erp.withTx(prismaExecutor(tx, dialect))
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

    const document = await erp.documents.get(ctx, issued.id)
    expect(document.status).toBe('partially_paid')
    const owed = await erp.ledger.balanceAsOf(ctx, receivable.id, '2026-12-31', 'UGX')
    expect(owed.amount).toBe('900000')

    // 3. A throw after PimaCore wrote rolls back the host row and PimaCore together.
    await expect(
      transaction(prisma, async (tx) => {
        await insertOrder(tx, dialect, 'ord_2', 'Hostel')
        await erp.withTx(prismaExecutor(tx, dialect)).parties.create(ctx, {
          kind: 'person',
          displayName: 'Rolled Back',
          roles: ['customer'],
        })
        throw new Error('host failure after PimaCore wrote')
      }),
    ).rejects.toThrow('host failure')

    const orders = await prisma.$queryRawUnsafe<{ id: string }[]>(
      'select id from host_order order by id',
    )
    expect(orders.map((row) => row.id)).toEqual(['ord_1'])
    const people = await erp.parties.list(ctx, {})
    expect(people.map((party) => party.displayName)).toEqual(['Amina N.'])

    // Everything read back through Prisma's value types still verifies.
    expect(await erp.verify(ctx)).toMatchObject({ valid: true })
    expect(await erp.audit.verify(ctx)).toMatchObject({ valid: true })
    await setup.check?.()
  } finally {
    await setup.close()
  }
}

describe('Prisma 7 integration', () => {
  it('works on SQLite through @prisma/adapter-better-sqlite3', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pimacore-prisma-'))
    const prisma = new SqliteClient({
      adapter: new PrismaBetterSqlite3({ url: `file:${path.join(dir, 'app.db')}` }),
    })
    await exercise({
      prisma,
      dialect: 'sqlite',
      close: async () => {
        await prisma.$disconnect()
        rmSync(dir, { recursive: true, force: true })
      },
    })
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'works on PostgreSQL through @prisma/adapter-pg',
    async () => {
      const url = engineUrls.postgres
      if (url === undefined) return
      const scratch = await openPostgres(url)
      const prisma = new PostgresClient({
        adapter: new PrismaPg({
          connectionString: url,
          options: `-c search_path=${scratch.schema}`,
        }),
      })
      await exercise({
        prisma,
        dialect: 'postgres',
        close: async () => {
          await prisma.$disconnect()
          await scratch.close()
        },
      })
    },
    120_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'works on MySQL through @prisma/adapter-mariadb',
    async () => {
      const url = engineUrls.mysql
      if (url === undefined) return
      const scratch = await openMysql(url)
      const parsed = new URL(url)
      const prisma = new MysqlClient({
        adapter: new PrismaMariaDb(
          {
            host: parsed.hostname,
            port: Number(parsed.port || 3306),
            user: decodeURIComponent(parsed.username),
            password: decodeURIComponent(parsed.password),
            database: scratch.database,
            allowPublicKeyRetrieval: true,
          },
          { useTextProtocol: true },
        ),
      })
      await exercise({
        prisma,
        dialect: 'mysql',
        close: async () => {
          await prisma.$disconnect()
          await scratch.close()
        },
      })
    },
    120_000,
  )
})

describe('Prisma on MySQL without the text protocol', () => {
  it.skipIf(engineUrls.mysql === undefined)(
    'fails with a fix that names useTextProtocol',
    async () => {
      const url = engineUrls.mysql
      if (url === undefined) return
      const scratch = await openMysql(url)
      const parsed = new URL(url)
      const prisma = new MysqlClient({
        adapter: new PrismaMariaDb({
          host: parsed.hostname,
          port: Number(parsed.port || 3306),
          user: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password),
          database: scratch.database,
          allowPublicKeyRetrieval: true,
        }),
      })
      try {
        const error = await prisma
          .$transaction((tx) => prismaExecutor(tx, 'mysql').execute('savepoint pimacore_probe'))
          .catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(ErpError)
        expect((error as ErpError).fix).toContain('useTextProtocol: true')
      } finally {
        await prisma.$disconnect()
        await scratch.close()
      }
    },
    60_000,
  )
})

/** `prisma migrate diff` from the live database to the Prisma schema, as Prisma sees it. */
function prismaDiff(url: string, schemaFile: string): string {
  const here = path.resolve(import.meta.dirname, '..')
  const config = path.join(here, `.diff-${process.pid}-${Date.now()}.config.ts`)
  writeFileSync(
    config,
    `export default { schema: ${JSON.stringify(path.join(here, schemaFile))}, datasource: { url: ${JSON.stringify(url)} } }\n`,
  )
  try {
    return execFileSync(
      process.execPath,
      [
        path.join(here, 'node_modules/prisma/build/index.js'),
        'migrate',
        'diff',
        '--config',
        config,
        '--from-config-datasource',
        '--to-schema',
        path.join(here, schemaFile),
      ],
      { cwd: here, encoding: 'utf8' },
    )
  } finally {
    rmSync(config, { force: true })
  }
}

describe('PimaCore in its own schema, beside Prisma', () => {
  it.skipIf(engineUrls.postgres === undefined)(
    'keeps its tables out of prisma migrate on PostgreSQL',
    async () => {
      const url = engineUrls.postgres
      if (url === undefined) return
      const scratch = await openPostgres(url)
      const core = `${scratch.schema}_core`
      const prisma = new PostgresClient({
        adapter: new PrismaPg({
          connectionString: url,
          options: `-c search_path=${scratch.schema}`,
        }),
      })
      const withSchema = (schema: string) => {
        const target = new URL(url)
        target.searchParams.set('schema', schema)
        return target.toString()
      }
      await exercise({
        prisma,
        dialect: 'postgres',
        schema: core,
        check: async () => {
          // Prisma, looking at the application's schema, sees none of PimaCore's tables...
          expect(prismaDiff(withSchema(scratch.schema), 'prisma/postgres.prisma')).not.toMatch(
            /ledger_|pimacore_|audit_/,
          )
          // ...while the same check pointed at PimaCore's schema does.
          expect(prismaDiff(withSchema(core), 'prisma/postgres.prisma')).toMatch(/ledger_account/)
        },
        close: async () => {
          await prisma.$executeRawUnsafe(`drop schema "${core}" cascade`)
          await prisma.$disconnect()
          await scratch.close()
        },
      })
    },
    180_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'runs in a separate database on MySQL',
    async () => {
      const url = engineUrls.mysql
      if (url === undefined) return
      const scratch = await openMysql(url)
      const core = `${scratch.database}_core`
      const parsed = new URL(url)
      const prisma = new MysqlClient({
        adapter: new PrismaMariaDb(
          {
            host: parsed.hostname,
            port: Number(parsed.port || 3306),
            user: decodeURIComponent(parsed.username),
            password: decodeURIComponent(parsed.password),
            database: scratch.database,
            allowPublicKeyRetrieval: true,
          },
          { useTextProtocol: true },
        ),
      })
      await exercise({
        prisma,
        dialect: 'mysql',
        schema: core,
        check: async () => {
          const tables = await prisma.$queryRawUnsafe<{ name: string }[]>(
            'select table_name as name from information_schema.tables where table_schema = database()',
          )
          expect(tables.map((row) => row.name)).toEqual(['host_order'])
        },
        close: async () => {
          await prisma.$executeRawUnsafe(`drop database \`${core}\``)
          await prisma.$disconnect()
          await scratch.close()
        },
      })
    },
    120_000,
  )
})
