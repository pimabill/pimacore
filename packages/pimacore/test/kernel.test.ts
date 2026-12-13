import { col, table, tableMigrations } from '@pimacore/storage'
import {
  bootErp,
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import {
  audit,
  type Ctx,
  defineCommand,
  defineModule,
  type ModuleRuntime,
  ctx as makeCtx,
  type SqlExecutor,
  s,
} from '../src/index'

/**
 * Kernel behaviour that only a real engine can show: a failed command rolls
 * back its own writes and leaves the host transaction usable, and
 * the sequences port is gapless and serialised under concurrency.
 */

const noteTable = table('kernel_note', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('body').notNull())
  t.primaryKey('tenant_id', 'id')
})

const addNote = defineCommand({
  name: 'note.add',
  permission: 'note.write',
  description: 'Add a note; the body "boom" fails after writing.',
  input: s.object({ id: s.string({ min: 1 }), body: s.string() }),
  async handler(cx, input) {
    const { executor, tenantId } = await cx.runtime.resolveDb(cx.ctx)
    const marks = cx.runtime.dialect === 'postgres' ? '$1, $2, $3' : '?, ?, ?'
    await executor.execute(`insert into kernel_note (tenant_id, id, body) values (${marks})`, [
      tenantId,
      input.id,
      input.body,
    ])
    cx.audit({ action: 'note.added', entityType: 'note', entityId: input.id, changes: {} })
    // A failing statement aborts the whole transaction on PostgreSQL unless
    // the savepoint is rolled back: exactly what the pipeline must handle.
    if (input.body === 'boom') await executor.query('select * from kernel_missing_table')
    return input.id
  },
})

const noteModule = defineModule({
  id: 'note',
  version: '0.1.0',
  permissions: ['note.write'],
  commands: [addNote],
  migrations: tableMigrations(noteTable),
  services: { note: (runtime: ModuleRuntime) => runtime },
})

const writer = makeCtx({ actor: { id: 'u_t', type: 'user' }, permissions: ['note.write'] })

async function boot(db: TestDatabase) {
  const erp = await bootErp({ db, modules: [audit(), noteModule] })
  const runtimeIn = (executor: SqlExecutor) => erp.withTx(executor).note
  const next = (executor: SqlExecutor, context: Ctx, name: string) =>
    runtimeIn(executor).sequences.next(context, name)
  return { erp, runtimeIn, next }
}

async function noteIds(db: TestDatabase): Promise<string[]> {
  const rows = await db.executor.query<{ id: string }>('select id from kernel_note order by id')
  return rows.map((row) => row.id)
}

function kernelSuite(open: () => Promise<TestDatabase>) {
  it('rolls back a failed command and keeps the host transaction usable', async () => {
    const db = await open()
    try {
      const { runtimeIn } = await boot(db)
      await db.inTransaction(async (tx) => {
        const runtime = runtimeIn(tx)
        await runtime.run(addNote, writer, { id: 'a', body: 'ok' })
        await expect(runtime.run(addNote, writer, { id: 'b', body: 'boom' })).rejects.toThrow()
        await runtime.run(addNote, writer, { id: 'c', body: 'ok' })
      })
      expect(await noteIds(db)).toEqual(['a', 'c'])
      const audited = await db.executor.query<{ entity_id: string }>(
        "select entity_id from audit_event where action = 'note.added' order by entity_id",
      )
      expect(audited.map((row) => row.entity_id)).toEqual(['a', 'c'])
    } finally {
      await db.close()
    }
  }, 60_000)

  it('allocates sequence numbers gaplessly, per tenant and name', async () => {
    const db = await open()
    try {
      const { next } = await boot(db)
      const other = makeCtx({ actor: writer.actor, tenantId: 't_other' })
      const draw = (context: Ctx, name: string) => db.inTransaction((tx) => next(tx, context, name))
      expect(await draw(writer, 'invoice.INV')).toBe(1n)
      expect(await draw(writer, 'invoice.INV')).toBe(2n)
      expect(await draw(writer, 'bill.BILL')).toBe(1n)
      expect(await draw(other, 'invoice.INV')).toBe(1n)

      // A number drawn in a rolled-back transaction is not consumed.
      await expect(
        db.inTransaction(async (tx) => {
          expect(await next(tx, writer, 'invoice.INV')).toBe(3n)
          throw new Error('abandon')
        }),
      ).rejects.toThrow('abandon')
      expect(await draw(writer, 'invoice.INV')).toBe(3n)

      await expect(draw(writer, 'bad name!')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    } finally {
      await db.close()
    }
  }, 60_000)
}

function concurrencySuite(open: () => Promise<TestDatabase>) {
  it('serialises concurrent draws, including the first one on a new name', async () => {
    const db = await open()
    try {
      const { next } = await boot(db)
      const drawn = await Promise.all(
        Array.from({ length: 12 }, () => db.inTransaction((tx) => next(tx, writer, 'race.R'))),
      )
      expect([...drawn].sort((a, b) => Number(a - b))).toEqual(
        Array.from({ length: 12 }, (_, i) => BigInt(i + 1)),
      )
    } finally {
      await db.close()
    }
  }, 60_000)
}

describe('kernel on sqlite', () => {
  kernelSuite(async () => openSqlite())
})

const pgUrl = engineUrls.postgres
describe.skipIf(pgUrl === undefined)('kernel on postgres (PIMACORE_TEST_PG_URL)', () => {
  const open = () => openPostgres(pgUrl as string)
  kernelSuite(open)
  concurrencySuite(open)
})

const mysqlUrl = engineUrls.mysql
describe.skipIf(mysqlUrl === undefined)('kernel on mysql (PIMACORE_TEST_MYSQL_URL)', () => {
  const open = () => openMysql(mysqlUrl as string)
  kernelSuite(open)
  concurrencySuite(open)
})
