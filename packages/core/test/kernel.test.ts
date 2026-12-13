import { describe, expect, it } from 'vitest'
import { defineCommand, defineQuery } from '../src/command'
import { auditSinkToken, provide, token, useDeps } from '../src/contracts'
import { ctx, systemActor } from '../src/ctx'
import { createErp, type Erp } from '../src/erp'
import { defineModule, type ModuleManifest, type ModuleRuntime, sortModules } from '../src/module'
import type { OutboxAppendInput, SqlExecutor } from '../src/ports'
import { s } from '../src/schema-builder'

function fakeExecutor(): SqlExecutor & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    dialect: 'sqlite',
    async query(sql: string) {
      calls.push(sql)
      return []
    },
    async execute(sql: string) {
      calls.push(sql)
      return { affected: 1 }
    },
  }
}

const appended: string[] = []
const auditModule = defineModule({
  id: 'audit',
  version: '0.1.0',
  provides: [
    provide(auditSinkToken, () => ({
      async append(_ctx: unknown, input: { action: string }) {
        appended.push(input.action)
      },
    })),
  ],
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

const counterInput = s.object({ by: s.integer({ min: 1 }) })

const increment = defineCommand({
  name: 'counter.increment',
  permission: 'counter.write',
  description: 'Increment the counter.',
  input: counterInput,
  async handler(cx, input) {
    cx.audit({ action: 'counter.incremented', entityType: 'counter', entityId: 'c', changes: {} })
    cx.emit({
      type: 'counter.incremented',
      aggregateType: 'counter',
      aggregateId: 'c',
      payload: { by: input.by },
    })
    return input.by
  },
})

const silent = defineCommand({
  name: 'counter.silent',
  permission: 'counter.write',
  description: 'Forgets to audit.',
  input: counterInput,
  async handler() {
    return 0
  },
})

const replay = defineCommand({
  name: 'counter.replay',
  permission: 'counter.write',
  description: 'An idempotent replay that writes nothing.',
  input: counterInput,
  async handler(cx) {
    cx.unchanged('replayed')
    return 0
  },
})

const confused = defineCommand({
  name: 'counter.confused',
  permission: 'counter.write',
  description: 'Says unchanged but audits.',
  input: counterInput,
  async handler(cx) {
    cx.unchanged('replayed')
    cx.audit({ action: 'counter.x', entityType: 'counter', entityId: 'c', changes: {} })
    return 0
  },
})

const read = defineQuery({
  name: 'counter.read',
  permission: 'counter.read',
  description: 'Read the counter.',
  input: s.object({}),
  async handler() {
    return 42
  },
})

const unlisted = defineQuery({
  name: 'counter.unlisted',
  permission: 'counter.read',
  description: 'Not in any manifest.',
  input: s.object({}),
  async handler() {
    return 0
  },
})

interface CounterInternal {
  increment(context: ReturnType<typeof ctx>, by: number): Promise<number>
}
const counterToken = token<CounterInternal>('counter')

const counterModule = defineModule({
  id: 'counter',
  version: '0.1.0',
  permissions: ['counter.write', 'counter.read'],
  commands: [increment, silent, replay, confused],
  queries: [read],
  provides: [
    provide(counterToken, (runtime: ModuleRuntime) => ({
      increment: (context, by) => runtime.runInternal(increment, context, { by }),
    })),
  ],
  // Exposes the runtime so tests can drive the public pipeline directly.
  services: { counter: (runtime: ModuleRuntime) => runtime },
})

const consumerDeps = { counter: counterToken }
const consumerModule = defineModule({
  id: 'consumer',
  version: '0.1.0',
  deps: consumerDeps,
  services: {
    consumer: (runtime: ModuleRuntime) => {
      const deps = useDeps(runtime, consumerDeps)
      return {
        bump: (context: ReturnType<typeof ctx>) => deps.counter.increment(context, 2),
      }
    },
  },
})

async function boot(
  modules: readonly ModuleManifest[] = [consumerModule, counterModule, auditModule],
) {
  const events: OutboxAppendInput[] = []
  const db = fakeExecutor()
  const erp = await createErp({
    db,
    modules,
    outbox: () => ({
      append: async (_ctx, event) => {
        events.push(event)
      },
    }),
  })
  return {
    erp: erp as Erp<readonly ModuleManifest[]> & {
      counter: ModuleRuntime
      consumer: { bump(context: ReturnType<typeof ctx>): Promise<number> }
    },
    db,
    events,
  }
}

const writer = ctx({ actor: systemActor, permissions: ['counter.write', 'counter.read'] })
const nobody = ctx({ actor: systemActor })

describe('command pipeline', () => {
  it('checks permission, validates, audits then emits, inside a savepoint', async () => {
    appended.length = 0
    const { erp, db, events } = await boot()
    await expect(erp.counter.run(increment, writer, { by: 3 })).resolves.toBe(3)
    expect(appended).toEqual(['counter.incremented'])
    expect(events.map((e) => e.type)).toEqual(['counter.incremented'])
    expect(db.calls.some((sql) => /^savepoint /i.test(sql))).toBe(true)
    expect(db.calls.some((sql) => /^release savepoint /i.test(sql))).toBe(true)
  })

  it('refuses callers without the permission, and bad input', async () => {
    const { erp } = await boot()
    await expect(erp.counter.run(increment, nobody, { by: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(erp.counter.run(increment, writer, { by: 0 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      details: expect.objectContaining({ path: 'by' }),
    })
  })

  it('fails a command that records no audit, and rolls back its savepoint', async () => {
    const { erp, db } = await boot()
    await expect(erp.counter.run(silent, writer, { by: 1 })).rejects.toMatchObject({
      code: 'MODULE_INVALID',
    })
    expect(db.calls.some((sql) => /^rollback to savepoint /i.test(sql))).toBe(true)
  })

  it('allows an explicit unchanged path, but not one that also audits', async () => {
    appended.length = 0
    const { erp } = await boot()
    await expect(erp.counter.run(replay, writer, { by: 1 })).resolves.toBe(0)
    expect(appended).toEqual([])
    await expect(erp.counter.run(confused, writer, { by: 1 })).rejects.toMatchObject({
      code: 'MODULE_INVALID',
    })
  })

  it('runs queries without a savepoint and refuses undeclared operations', async () => {
    const { erp, db } = await boot()
    await expect(erp.counter.run(read, writer, {})).resolves.toBe(42)
    expect(db.calls).toEqual([])
    await expect(erp.counter.run(unlisted, writer, {})).rejects.toMatchObject({
      code: 'MODULE_INVALID',
    })
  })

  it('lets internal APIs skip the permission check, not validation or audit', async () => {
    appended.length = 0
    const { erp } = await boot()
    await expect(erp.consumer.bump(nobody)).resolves.toBe(2)
    expect(appended).toEqual(['counter.incremented'])
  })

  it('rejects malformed operation names', () => {
    expect(() =>
      defineCommand({
        name: 'Increment',
        permission: 'counter.write',
        description: '',
        input: counterInput,
        handler: async () => 0,
      }),
    ).toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
  })
})

describe('module contracts', () => {
  it('orders providers before dependents from deps alone', () => {
    const ordered = sortModules([consumerModule, counterModule, auditModule])
    expect(ordered.map((m) => m.id).indexOf('counter')).toBeLessThan(
      ordered.map((m) => m.id).indexOf('consumer'),
    )
  })

  it('refuses a missing or duplicate provider', async () => {
    await expect(boot([consumerModule, auditModule])).rejects.toMatchObject({
      code: 'MODULE_INVALID',
    })
    const twin = defineModule({
      id: 'twin',
      version: '0.1.0',
      provides: [provide(counterToken, () => ({ increment: async () => 0 }))],
      services: {},
    })
    await expect(boot([counterModule, twin, auditModule])).rejects.toMatchObject({
      code: 'MODULE_INVALID',
    })
  })

  it('refuses duplicate operation names and undeclared permissions', async () => {
    const clash = defineModule({
      id: 'clash',
      version: '0.1.0',
      permissions: ['counter.write'],
      commands: [increment],
      services: {},
    })
    await expect(boot([counterModule, clash, auditModule])).rejects.toMatchObject({
      code: 'MODULE_INVALID',
    })
    const undeclared = defineModule({
      id: 'undeclared',
      version: '0.1.0',
      queries: [read],
      services: {},
    })
    await expect(boot([undeclared, auditModule])).rejects.toMatchObject({
      code: 'MODULE_INVALID',
    })
  })

  it('rejects malformed token ids and reports a missing provider at call time', async () => {
    expect(() => token('Ledger')).toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
    const { erp } = await boot()
    const deps = useDeps({ internals: {} } as unknown as ModuleRuntime, {
      missing: token<unknown>('missing'),
    })
    expect(() => deps.missing).toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
    expect(erp.describe().modules.find((m) => m.id === 'consumer')?.deps).toEqual(['counter'])
  })

  it('describes every operation with its JSON Schema', async () => {
    const { erp } = await boot()
    const operations = erp.describe().operations
    expect(operations.map((o) => o.name)).toEqual([
      'counter.confused',
      'counter.increment',
      'counter.read',
      'counter.replay',
      'counter.silent',
    ])
    expect(operations.find((o) => o.name === 'counter.increment')).toMatchObject({
      kind: 'command',
      module: 'counter',
      permission: 'counter.write',
      input: { type: 'object', required: ['by'] },
    })
  })
})
