import { describe, expect, it } from 'vitest'
import { defineCommand, defineQuery } from '../src/command'
import { auditSinkToken, provide } from '../src/contracts'
import { ctx as makeCtx, systemActor } from '../src/ctx'
import { createErp } from '../src/erp'
import { defineModule, type ModuleRuntime } from '../src/module'
import type { SqlExecutor, TransactionRunner } from '../src/ports'
import { s } from '../src/schema-builder'

interface Recorded extends SqlExecutor {
  readonly name: string
}

const log: string[] = []

function executor(name: string): Recorded {
  return {
    name,
    dialect: 'sqlite',
    async query(sql: string) {
      log.push(`${name}: ${sql}`)
      return []
    },
    async execute(sql: string) {
      log.push(`${name}: ${sql}`)
      return { affected: 1 }
    },
  }
}

const noInput = s.object({})

const inner = defineCommand({
  name: 'demo.inner',
  permission: 'demo.write',
  description: 'A command another command calls.',
  input: noInput,
  async handler(cx) {
    const db = await cx.runtime.resolveDb(cx.ctx)
    await db.executor.execute('insert inner')
    cx.audit({ action: 'demo.inner', entityType: 'demo', entityId: '1', changes: {} })
    return 'inner'
  },
})

const write = defineCommand({
  name: 'demo.write',
  permission: 'demo.write',
  description: 'Writes, then optionally fails.',
  input: s.object({ fail: s.boolean().optional(), nested: s.boolean().optional() }),
  async handler(cx, input) {
    const db = await cx.runtime.resolveDb(cx.ctx)
    await db.executor.execute('insert write')
    if (input.nested === true) await cx.runtime.runInternal(inner, cx.ctx, {})
    if (input.fail === true) throw new Error('refused after the first write')
    cx.audit({ action: 'demo.write', entityType: 'demo', entityId: '1', changes: {} })
    return 'written'
  },
})

const read = defineQuery({
  name: 'demo.read',
  permission: 'demo.write',
  description: 'Reads.',
  input: noInput,
  async handler(cx) {
    const db = await cx.runtime.resolveDb(cx.ctx)
    await db.executor.query('select read')
    return 'read'
  },
})

const sink = {
  async append() {},
}
const auditModule = defineModule({
  id: 'audit',
  version: '0.1.0',
  provides: [provide(auditSinkToken, () => sink)],
  services: {
    audit: () => ({
      async verify() {
        return { valid: true }
      },
      async timeline() {
        return []
      },
    }),
  },
})

const demoModule = defineModule({
  id: 'demo',
  version: '0.1.0',
  dependsOn: ['audit'],
  permissions: ['demo.write'],
  commands: [write, inner],
  queries: [read],
  services: { demo: (runtime: ModuleRuntime) => runtime },
})

const caller = makeCtx({ tenantId: 't_demo', actor: systemActor, permissions: ['demo.write'] })

/** A runner that opens "transactions" on its own executor and records begin, commit and rollback. */
function runner(): TransactionRunner & { opened: number } {
  const state = { opened: 0 }
  return Object.assign(state, {
    async transaction<T>(run: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      state.opened += 1
      log.push('runner: begin')
      try {
        const result = await run(executor('tx'))
        log.push('runner: commit')
        return result
      } catch (error) {
        log.push('runner: rollback')
        throw error
      }
    },
  })
}

async function boot(options: { transactions?: TransactionRunner; outsideTransaction?: string }) {
  log.length = 0
  return createErp({
    db: executor('default'),
    modules: [auditModule, demoModule],
    outbox: () => ({ append: async () => {} }),
    ...(options.transactions === undefined ? {} : { transactions: options.transactions }),
    ...(options.outsideTransaction === undefined
      ? {}
      : { outsideTransaction: options.outsideTransaction as 'allow' }),
  })
}

const writes = () => log.filter((line) => line.includes('insert'))

describe('commands outside a transaction', () => {
  it('runs on the default executor, as before, when nothing is configured', async () => {
    const erp = await boot({})
    await expect(erp.execute('demo.write', caller, {})).resolves.toBe('written')
    expect(writes()).toEqual(['default: insert write'])
  })

  it('runs each command in its own transaction when a runner is given', async () => {
    const transactions = runner()
    const erp = await boot({ transactions })
    await expect(erp.execute('demo.write', caller, {})).resolves.toBe('written')
    expect(transactions.opened).toBe(1)
    expect(writes()).toEqual(['tx: insert write'])
    expect(log.at(0)).toBe('runner: begin')
    expect(log.at(-1)).toBe('runner: commit')
  })

  it('rolls the transaction back when the command fails, and does not retry', async () => {
    const transactions = runner()
    const erp = await boot({ transactions })
    await expect(erp.execute('demo.write', caller, { fail: true })).rejects.toThrow(
      'refused after the first write',
    )
    expect(transactions.opened).toBe(1)
    expect(log.at(-1)).toBe('runner: rollback')
    expect(log).not.toContain('runner: commit')
  })

  it('opens one transaction for a command that calls another', async () => {
    const transactions = runner()
    const erp = await boot({ transactions })
    await erp.execute('demo.write', caller, { nested: true })
    expect(transactions.opened).toBe(1)
    expect(writes()).toEqual(['tx: insert write', 'tx: insert inner'])
  })

  it('leaves queries on the default executor with no transaction', async () => {
    const transactions = runner()
    const erp = await boot({ transactions })
    await erp.execute('demo.read', caller, {})
    expect(transactions.opened).toBe(0)
    expect(log).toEqual(['default: select read'])
  })

  it('never opens another transaction on a withTx handle', async () => {
    const transactions = runner()
    const erp = await boot({ transactions })
    await erp.withTx(executor('host')).execute('demo.write', caller, { nested: true })
    expect(transactions.opened).toBe(0)
    expect(writes()).toEqual(['host: insert write', 'host: insert inner'])
  })
})

describe("outsideTransaction: 'refuse'", () => {
  it('refuses a command on the default handle before writing, with a fix', async () => {
    const erp = await boot({ outsideTransaction: 'refuse' })
    const refused = erp.execute('demo.write', caller, {})
    await expect(refused).rejects.toMatchObject({
      code: 'TRANSACTION_REQUIRED',
      details: { operation: 'demo.write' },
    })
    await expect(refused).rejects.toSatisfy((error: { fix: string }) =>
      /withTx.*transactions/.test(error.fix),
    )
    expect(log).toEqual([])
  })

  it('still runs queries and withTx commands', async () => {
    const erp = await boot({ outsideTransaction: 'refuse' })
    await expect(erp.execute('demo.read', caller, {})).resolves.toBe('read')
    await expect(erp.withTx(executor('host')).execute('demo.write', caller, {})).resolves.toBe(
      'written',
    )
    expect(writes()).toEqual(['host: insert write'])
  })

  it('lets a runner serve the commands instead of refusing them', async () => {
    const transactions = runner()
    const erp = await boot({ transactions, outsideTransaction: 'refuse' })
    await expect(erp.execute('demo.write', caller, {})).resolves.toBe('written')
    expect(transactions.opened).toBe(1)
  })

  it('rejects a value that is neither allow nor refuse', async () => {
    await expect(boot({ outsideTransaction: 'sometimes' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })
})
