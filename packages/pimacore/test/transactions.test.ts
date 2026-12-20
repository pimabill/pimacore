import { type Ctx, FixedClock, Money, type TransactionRunner } from '@pimacore/core'
import {
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import {
  approvals,
  catalog,
  createErp,
  documents,
  inventory,
  ledger,
  parties,
  settings,
} from '../src/index'

/**
 * Commands called outside a host transaction: atomic with a `transactions`
 * runner, refused with `outsideTransaction: 'refuse'`, and unchanged on a
 * `withTx` handle. The case is P3-09's: an invoice past stock that the stock
 * module refuses must not stay posted.
 */

const modules = [parties(), catalog(), approvals(), ledger(), documents(), settings(), inventory()]

const ctx: Ctx = {
  tenantId: 't_shop',
  actor: { id: 'u_storekeeper', type: 'user' },
  permissions: new Set([
    'inventory.read',
    'inventory.write',
    'documents.read',
    'documents.write',
    'documents.submit',
    'documents.post',
    'documents.void',
    'documents.approve',
    'parties.read',
    'parties.write',
    'catalog.read',
    'catalog.write',
    'approvals.read',
    'approvals.rules',
    'settings.read',
    'settings.write',
    'ledger.read',
    'ledger.post',
    'ledger.account.write',
    'ledger.period.write',
    'audit.read',
    'fields.read',
  ]),
}

const clock = new FixedClock('2026-09-01T08:00:00Z')

type Options = {
  transactions?: TransactionRunner
  outsideTransaction?: 'allow' | 'refuse'
}

async function boot(db: TestDatabase, options: Options = {}) {
  return createErp({ db: db.executor, modules, clock, ...options })
}

interface Shop {
  readonly item: string
  readonly location: string
  readonly customer: string
}

async function setUpShop(db: TestDatabase): Promise<Shop> {
  const erp = await boot(db)
  await erp.migrate()
  const account = async (code: string, type: 'asset' | 'liability' | 'income' | 'expense') =>
    (
      await erp.ledger.createAccount(ctx, {
        code,
        name: `Account ${code}`,
        type,
        normalBalance: type === 'asset' || type === 'expense' ? 'debit' : 'credit',
        currency: 'UGX',
      })
    ).id
  const receivable = await account('1100', 'asset')
  const stock = await account('1300', 'asset')
  const revenue = await account('4000', 'income')
  const vat = await account('2200', 'liability')
  const cogs = await account('5000', 'expense')
  const adjust = await account('5100', 'expense')
  const purchases = await account('5200', 'expense')
  await erp.ledger.createPeriod(ctx, { startsOn: '2026-07-01', endsOn: '2026-12-31' })
  await erp.documents.createTaxCode(ctx, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
  await erp.documents.createPostingRule(ctx, {
    documentType: 'invoice',
    legs: [
      { role: 'receivable', accountId: receivable, direction: 'debit' },
      { role: 'revenue', accountId: revenue, direction: 'credit' },
      { role: 'tax', accountId: vat, direction: 'credit' },
    ],
  })
  const location = await erp.inventory.createLocation(ctx, { code: 'KLA', name: 'Kampala store' })
  await erp.settings.set(ctx, 'inventory.asset_account_id', stock)
  await erp.settings.set(ctx, 'inventory.cogs_account_id', cogs)
  await erp.settings.set(ctx, 'inventory.adjustment_account_id', adjust)
  await erp.settings.set(ctx, 'inventory.purchases_account_id', purchases)
  await erp.settings.set(ctx, 'inventory.default_location_id', location.id)
  await erp.settings.set(ctx, 'inventory.document_shortfall', 'reject')
  const item = await erp.catalog.create(ctx, {
    code: 'HW-RTR',
    name: 'Router',
    unit: 'unit',
    unitPrice: Money.of(450_000n, 'UGX'),
    taxCode: 'VAT18',
  })
  await erp.inventory.track(ctx, item.id)
  const customer = await erp.parties.create(ctx, {
    kind: 'organisation',
    displayName: 'Mengo Diagnostics Centre',
    roles: ['customer'],
  })
  await erp.inventory.receive(ctx, {
    locationId: location.id,
    lines: [{ itemId: item.id, quantity: '2', unitCost: Money.of(300_000n, 'UGX') }],
    idempotencyKey: 'opening',
  })
  return { item: item.id, location: location.id, customer: customer.id }
}

const invoiceFor = (erp: Awaited<ReturnType<typeof boot>>, shop: Shop, quantity: string) =>
  erp.documents.issueInvoice(ctx, {
    partyId: shop.customer,
    currency: 'UGX',
    occurredOn: '2026-09-01',
    idempotencyKey: `invoice-${quantity}`,
    lines: [
      {
        description: 'Router',
        itemId: shop.item,
        quantity,
        unitPrice: Money.of(450_000n, 'UGX'),
        taxCode: 'VAT18',
      },
    ],
  })

const receive = (erp: Awaited<ReturnType<typeof boot>>, shop: Shop, key: string) =>
  erp.inventory.receive(ctx, {
    locationId: shop.location,
    lines: [{ itemId: shop.item, quantity: '1', unitCost: Money.of(300_000n, 'UGX') }],
    idempotencyKey: key,
  })

async function journals(db: TestDatabase): Promise<number> {
  const [row] = await db.executor.query<{ n: unknown }>('select count(*) as n from ledger_journal')
  return Number(row?.n)
}

async function invoices(erp: Awaited<ReturnType<typeof boot>>): Promise<number> {
  return (await erp.documents.list(ctx, { type: 'invoice' })).length
}

/** Wraps a runner to count the transactions it opens. */
function counting(runner: TransactionRunner): TransactionRunner & { opened: number } {
  const state = { opened: 0 }
  return Object.assign(state, {
    transaction: <T>(run: Parameters<TransactionRunner['transaction']>[0]) => {
      state.opened += 1
      return runner.transaction(run) as Promise<T>
    },
  })
}

async function scene(
  open: () => Promise<TestDatabase>,
  work: (db: TestDatabase, shop: Shop) => Promise<void>,
) {
  const db = await open()
  try {
    await work(db, await setUpShop(db))
  } finally {
    await db.close()
  }
}

function suite(open: () => Promise<TestDatabase>) {
  it('without a runner, a refused invoice keeps what it wrote on PostgreSQL and MySQL', () =>
    scene(open, async (db, shop) => {
      const erp = await boot(db)
      const before = await journals(db)
      await expect(invoiceFor(erp, shop, '5')).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' })
      if (db.engine === 'sqlite') {
        // SQLite turns the outermost savepoint into a transaction.
        expect(await journals(db)).toBe(before)
        expect(await invoices(erp)).toBe(0)
      } else {
        expect(await journals(db)).toBe(before + 1)
        expect(await invoices(erp)).toBe(1)
      }
    }))

  it('with a runner, a refused invoice leaves nothing and a good one commits', () =>
    scene(open, async (db, shop) => {
      const transactions = counting(db.transactions)
      const erp = await boot(db, { transactions })
      const before = await journals(db)
      await expect(invoiceFor(erp, shop, '5')).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' })
      expect(transactions.opened).toBe(1)
      expect(await journals(db)).toBe(before)
      expect(await invoices(erp)).toBe(0)
      expect(await erp.inventory.moves(ctx, { sourceType: 'document' })).toEqual([])

      const invoice = await invoiceFor(erp, shop, '2')
      expect(transactions.opened).toBe(2)
      expect(await journals(db)).toBeGreaterThan(before)
      expect(await invoices(erp)).toBe(1)
      expect((await erp.documents.list(ctx, { type: 'invoice' }))[0]?.id).toBe(invoice.id)
    }))

  it('opens no transaction for a query', () =>
    scene(open, async (db) => {
      const transactions = counting(db.transactions)
      const erp = await boot(db, { transactions })
      await erp.inventory.moves(ctx)
      expect(transactions.opened).toBe(0)
    }))

  it('on a withTx handle opens no transaction, and the host rollback discards the command', () =>
    scene(open, async (db, shop) => {
      const transactions = counting(db.transactions)
      const erp = await boot(db, { transactions })
      const movesBefore = (await erp.inventory.moves(ctx)).length
      await expect(
        db.inTransaction(async (tx) => {
          await receive(erp.withTx(tx), shop, 'inside')
          throw new Error('host rolls back')
        }),
      ).rejects.toThrow('host rolls back')
      expect(transactions.opened).toBe(0)
      expect((await erp.inventory.moves(ctx)).length).toBe(movesBefore)

      await db.inTransaction((tx) => receive(erp.withTx(tx), shop, 'inside-kept'))
      expect(transactions.opened).toBe(0)
      expect((await erp.inventory.moves(ctx)).length).toBe(movesBefore + 1)
    }))

  it("with outsideTransaction: 'refuse', refuses a default-handle command and writes nothing", () =>
    scene(open, async (db, shop) => {
      const erp = await boot(db, { outsideTransaction: 'refuse' })
      const movesBefore = (await erp.inventory.moves(ctx)).length
      await expect(receive(erp, shop, 'outside')).rejects.toMatchObject({
        code: 'TRANSACTION_REQUIRED',
      })
      await expect(erp.execute('inventory.stock.receive', ctx, {})).rejects.toMatchObject({
        code: 'TRANSACTION_REQUIRED',
      })
      // Queries still work, and so do commands on a withTx handle.
      expect((await erp.inventory.moves(ctx)).length).toBe(movesBefore)
      await db.inTransaction((tx) => receive(erp.withTx(tx), shop, 'inside'))
      expect((await erp.inventory.moves(ctx)).length).toBe(movesBefore + 1)
    }))
}

describe('commands outside a transaction on sqlite', () => {
  suite(async () => openSqlite())
})

describe.skipIf(engineUrls.postgres === undefined)(
  'commands outside a transaction on postgres',
  () => {
    suite(async () => {
      if (engineUrls.postgres === undefined) throw new Error('no postgres')
      return openPostgres(engineUrls.postgres)
    })
  },
)

describe.skipIf(engineUrls.mysql === undefined)('commands outside a transaction on mysql', () => {
  suite(async () => {
    if (engineUrls.mysql === undefined) throw new Error('no mysql')
    return openMysql(engineUrls.mysql)
  })
})
