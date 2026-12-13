import { describe, expect, it } from 'vitest'
import { type CommandContext, defineCommand, defineQuery, MAX_EVENT_DEPTH } from '../src/command'
import { auditSinkToken, provide } from '../src/contracts'
import { ctx, systemActor } from '../src/ctx'
import { createErp } from '../src/erp'
import { defineModule, type ModuleManifest } from '../src/module'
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

function auditModule(appended: string[]) {
  return defineModule({
    id: 'audit',
    version: '0.1.0',
    provides: [
      provide(auditSinkToken, () => ({
        async append(_ctx: unknown, input: { action: string }) {
          appended.push(input.action)
        },
      })),
    ],
    queries: [
      defineQuery({
        name: 'audit.verify',
        permission: 'audit.verify',
        description: 'Always valid here.',
        input: s.object({}),
        handler: async () => ({ valid: true, checked: 1 }),
      }),
    ],
    permissions: ['audit.verify'],
    services: {
      audit: () => ({ verify: async () => ({ valid: true }), timeline: async () => [] }),
    },
  })
}

const placeOrder = defineCommand({
  name: 'shop.order.place',
  permission: 'shop.write',
  description: 'Place an order.',
  input: s.object({ id: s.id() }),
  async handler(cx, input) {
    cx.audit({ action: 'order.placed', entityType: 'order', entityId: input.id, changes: {} })
    cx.emit({
      type: 'order.placed',
      aggregateType: 'order',
      aggregateId: input.id,
      payload: { id: input.id },
    })
    return input.id
  },
})

const shop = defineModule({
  id: 'shop',
  version: '0.1.0',
  permissions: ['shop.write', 'shop.read'],
  commands: [placeOrder],
  queries: [
    defineQuery({
      name: 'shop.verify',
      permission: 'shop.read',
      description: 'Reports one issue.',
      input: s.object({}),
      handler: async () => ({ valid: false, issues: ['drift'] }),
    }),
    defineQuery({
      name: 'shop.secret',
      permission: 'shop.read',
      internal: true,
      description: 'Internal.',
      input: s.object({}),
      handler: async () => 'secret',
    }),
  ],
  emits: ['order.placed', 'stock.reserved'],
  services: {},
})

function stock(
  handle: (cx: CommandContext, event: OutboxAppendInput) => Promise<void>,
): ModuleManifest {
  return defineModule({
    id: 'stock',
    version: '0.1.0',
    listensTo: ['order.placed'],
    on: { 'order.placed': handle },
    services: {},
  })
}

async function boot(modules: readonly ModuleManifest[], appended: string[] = []) {
  const events: OutboxAppendInput[] = []
  const db = fakeExecutor()
  const erp = await createErp({
    db,
    modules: [auditModule(appended), ...modules],
    outbox: () => ({ append: async (_ctx, event) => void events.push(event) }),
  })
  return { erp, db, events, appended }
}

const writer = ctx({ actor: systemActor, permissions: ['shop.write', 'shop.read', 'audit.verify'] })

describe('in-transaction event handlers', () => {
  it('run after the emitting command flushes, inside its savepoint, with their own audit', async () => {
    const seen: string[] = []
    const { erp, appended, events } = await boot([
      shop,
      stock(async (cx, event) => {
        seen.push(`${event.type}:${String(event.payload.id)}`)
        cx.audit({
          action: 'stock.reserved',
          entityType: 'order',
          entityId: String(event.payload.id),
          changes: {},
        })
        cx.emit({ type: 'stock.reserved', aggregateType: 'order', aggregateId: 'o1', payload: {} })
      }),
    ])
    await erp.execute('shop.order.place', writer, { id: 'o1' })
    expect(seen).toEqual(['order.placed:o1'])
    expect(appended).toEqual(['order.placed', 'stock.reserved'])
    expect(events.map((e) => e.type)).toEqual(['order.placed', 'stock.reserved'])
    expect(erp.describe().modules.find((m) => m.id === 'stock')).toMatchObject({
      handles: ['order.placed'],
    })
  })

  it('abort the emitting command when they throw or skip audit', async () => {
    const failing = await boot([
      shop,
      stock(async () => {
        throw new Error('out of stock')
      }),
    ])
    await expect(failing.erp.execute('shop.order.place', writer, { id: 'o2' })).rejects.toThrow(
      'out of stock',
    )
    expect(failing.db.calls.some((sql) => /^rollback to savepoint /i.test(sql))).toBe(true)

    const silent = await boot([shop, stock(async () => {})])
    await expect(
      silent.erp.execute('shop.order.place', writer, { id: 'o3' }),
    ).rejects.toMatchObject({
      code: 'MODULE_INVALID',
      message: expect.stringContaining('stock handler for order.placed'),
    })
    const quiet = await boot([shop, stock(async (cx) => cx.unchanged('nothing to reserve'))])
    await expect(quiet.erp.execute('shop.order.place', writer, { id: 'o4' })).resolves.toBe('o4')
  })

  it('refuse a cycle past the depth limit', async () => {
    const loop = defineModule({
      id: 'loop',
      version: '0.1.0',
      emits: ['loop.tick'],
      listensTo: ['loop.tick', 'order.placed'],
      on: {
        'order.placed': async (cx) => {
          cx.audit({ action: 'loop.start', entityType: 'loop', entityId: 'l', changes: {} })
          cx.emit({ type: 'loop.tick', aggregateType: 'loop', aggregateId: 'l', payload: {} })
        },
        'loop.tick': async (cx) => {
          cx.audit({ action: 'loop.tick', entityType: 'loop', entityId: 'l', changes: {} })
          cx.emit({ type: 'loop.tick', aggregateType: 'loop', aggregateId: 'l', payload: {} })
        },
      },
      services: {},
    })
    const { erp } = await boot([shop, loop])
    await expect(erp.execute('shop.order.place', writer, { id: 'o5' })).rejects.toMatchObject({
      code: 'MODULE_INVALID',
      message: expect.stringContaining(`more than ${MAX_EVENT_DEPTH} deep`),
    })
  })

  it('must be listed in listensTo', async () => {
    const sloppy = defineModule({
      id: 'sloppy',
      version: '0.1.0',
      on: { 'order.placed': async (cx) => cx.unchanged('x') },
      services: {},
    })
    await expect(boot([shop, sloppy])).rejects.toMatchObject({ code: 'MODULE_INVALID' })
  })
})

describe('erp.execute and erp.verify', () => {
  it('runs public operations by name, refusing unknown and internal ones', async () => {
    const { erp } = await boot([shop])
    await expect(erp.execute('shop.order.place', writer, { id: 'o6' })).resolves.toBe('o6')
    await expect(
      erp.execute('shop.order.place', writer, { id: 'o6', extra: 1 }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(
      erp.execute('shop.order.place', ctx({ actor: systemActor }), { id: 'o7' }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(erp.execute('shop.secret', writer, {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(erp.execute('shop.missing', writer, {})).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('combines every module verify query', async () => {
    const { erp } = await boot([shop])
    const result = await erp.verify(writer)
    expect(result.valid).toBe(false)
    expect(result.modules).toEqual({
      audit: { valid: true, checked: 1 },
      shop: { valid: false, issues: ['drift'] },
    })
  })
})
