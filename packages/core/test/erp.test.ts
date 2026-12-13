import { describe, expect, it } from 'vitest'
import { auditSinkToken, provide } from '../src/contracts'
import { ctx, systemActor } from '../src/ctx'
import { type CreateErpOptions, createErp, type Erp } from '../src/erp'
import { defineModule, type ModuleManifest, type ModuleRuntime } from '../src/module'
import type { SqlExecutor } from '../src/ports'

/** Core's createErp requires an outbox factory; storage supplies the real one. */
function erpWith<const M extends readonly ModuleManifest[]>(
  options: CreateErpOptions<M>,
): Promise<Erp<M>> {
  return createErp({ ...options, outbox: () => ({ append: async () => {} }) })
}

function fakeExecutor(dialect?: SqlExecutor['dialect']): SqlExecutor & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    ...(dialect === undefined ? {} : { dialect }),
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

function auditStub() {
  const appended: { action: string }[] = []
  const service = {
    appended,
    async append(_ctx: unknown, input: { action: string }) {
      appended.push(input)
    },
    async verify() {
      return { valid: true }
    },
    async timeline() {
      return []
    },
  }
  return defineModule({
    id: 'audit',
    version: '0.1.0',
    services: { audit: () => service },
    provides: [provide(auditSinkToken, () => service)],
    permissions: ['audit.read'],
  })
}

interface DemoService {
  readonly seenExecutors: SqlExecutor[]
  whoami(context: ReturnType<typeof ctx>): Promise<string>
}

function demoModule() {
  return defineModule({
    id: 'demo',
    version: '0.1.0',
    dependsOn: ['audit'],
    services: {
      demo: (runtime: ModuleRuntime) => {
        const seenExecutors: SqlExecutor[] = []
        const service: DemoService = {
          seenExecutors,
          async whoami(context) {
            const db = await runtime.resolveDb(context)
            seenExecutors.push(db.executor)
            await runtime.audit(context, {
              action: 'demo.pinged',
              entityType: 'demo',
              entityId: '1',
              changes: {},
            })
            return db.tenantId
          },
        }
        return service
      },
    },
    permissions: ['demo.read'],
  })
}

describe('createErp', () => {
  it('binds services, merges permissions and describes the kernel', async () => {
    const db = fakeExecutor('sqlite')
    const erp = await erpWith({ db, modules: [demoModule(), auditStub()] })

    expect(erp.permissions).toEqual(['audit.read', 'demo.read'])
    expect(erp.dialect).toBe('sqlite')
    expect(erp.describe().modules.map((m) => m.id)).toEqual(['audit', 'demo'])
    expect(erp.describe().permissions).toEqual(['audit.read', 'demo.read'])
    expect(erp.demo).toBe(erp.services.demo)
  })

  it('resolves the default executor and emits through the audit sink', async () => {
    const db = fakeExecutor('sqlite')
    const audit = auditStub()
    const erp = await erpWith({ db, modules: [audit, demoModule()] })

    const tenant = await erp.demo.whoami(ctx({ actor: systemActor }))
    expect(tenant).toBe('t_default')
    expect(erp.demo.seenExecutors).toEqual([db])
    expect(erp.audit.appended.map((entry) => entry.action)).toEqual(['demo.pinged'])
  })

  it('withTx rebinds every service to the host transaction executor', async () => {
    const db = fakeExecutor('postgres')
    const tx = fakeExecutor('postgres')
    const erp = await erpWith({ db, modules: [auditStub(), demoModule()] })

    const bound = erp.withTx(tx)
    await bound.demo.whoami(ctx({ actor: systemActor, tenantId: 't_acme' }))
    expect(bound.demo.seenExecutors).toEqual([tx])
    // The unbound handle still uses the default executor.
    await erp.demo.whoami(ctx({ actor: systemActor }))
    expect(erp.demo.seenExecutors).toEqual([db])
  })

  it('binds the audit sink per withTx handle, never across handles', async () => {
    // Regression: the sink used to be one shared variable, so creating a
    // second handle rewired the first handle's audit writes into the second
    // handle's transaction — deadlocking concurrent postings on real engines.
    const auditedExecutors: SqlExecutor[] = []
    const recordingAudit = defineModule({
      id: 'audit',
      version: '0.1.0',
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
      provides: [
        provide(auditSinkToken, (runtime: ModuleRuntime) => ({
          async append(context: ReturnType<typeof ctx>) {
            auditedExecutors.push((await runtime.resolveDb(context)).executor)
          },
        })),
      ],
      permissions: ['audit.read'],
    })

    const db = fakeExecutor('postgres')
    const txA = fakeExecutor('postgres')
    const txB = fakeExecutor('postgres')
    const erp = await erpWith({ db, modules: [recordingAudit, demoModule()] })
    const handleA = erp.withTx(txA)
    erp.withTx(txB) // creating B after A must not rewire A

    await handleA.demo.whoami(ctx({ actor: systemActor }))
    expect(auditedExecutors).toEqual([txA])
  })

  it('exposes late-bound peer services on the runtime, bound per withTx handle', async () => {
    interface ProviderService {
      ping(context: ReturnType<typeof ctx>): Promise<SqlExecutor>
    }
    const provider = defineModule({
      id: 'provider',
      version: '0.1.0',
      services: {
        provider: (runtime: ModuleRuntime): ProviderService => ({
          async ping(context) {
            return (await runtime.resolveDb(context)).executor
          },
        }),
      },
      permissions: ['provider.read'],
    })
    const consumer = defineModule({
      id: 'consumer',
      version: '0.1.0',
      services: {
        consumer: (runtime: ModuleRuntime) => ({
          async pingProvider(context: ReturnType<typeof ctx>): Promise<SqlExecutor> {
            const peer = runtime.services.provider as ProviderService
            return peer.ping(context)
          },
        }),
      },
      permissions: ['consumer.read'],
    })

    const db = fakeExecutor('postgres')
    const txA = fakeExecutor('postgres')
    const txB = fakeExecutor('postgres')
    // Consumer is constructed before provider; late binding must still work.
    const erp = await erpWith({ db, modules: [auditStub(), consumer, provider] })
    expect(await erp.consumer.pingProvider(ctx({ actor: systemActor }))).toBe(db)

    const handleA = erp.withTx(txA)
    erp.withTx(txB) // must not rewire handle A's peer to B's transaction
    expect(await handleA.consumer.pingProvider(ctx({ actor: systemActor }))).toBe(txA)
  })

  it('refuses a withTx executor on another dialect', async () => {
    const erp = await erpWith({
      db: fakeExecutor('postgres'),
      modules: [auditStub(), demoModule()],
    })
    expect(() => erp.withTx(fakeExecutor('mysql'))).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('refuses to run without the mandatory audit module', async () => {
    await expect(
      erpWith({ db: fakeExecutor('sqlite'), modules: [demoModule()] }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
  })

  it('refuses an executor with no dialect stamp and no explicit dialect', async () => {
    await expect(
      erpWith({ db: fakeExecutor(), modules: [auditStub(), demoModule()] }),
    ).rejects.toThrowError(
      // The actionable hint lands in `fix`, not in `details`.
      expect.objectContaining({
        code: 'INVALID_INPUT',
        fix: expect.stringContaining('pgExecutor()'),
        details: undefined,
      }),
    )
  })

  it('rejects duplicate permissions across modules', async () => {
    const other = defineModule({
      id: 'other',
      version: '0.1.0',
      services: { other: () => ({}) },
      permissions: ['demo.read'],
    })
    await expect(
      erpWith({ db: fakeExecutor('sqlite'), modules: [auditStub(), demoModule(), other] }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
  })

  it('rejects a service name that collides with the Erp handle', async () => {
    const bad = defineModule({
      id: 'bad',
      version: '0.1.0',
      services: { describe: () => ({}) },
    })
    await expect(
      erpWith({ db: fakeExecutor('sqlite'), modules: [auditStub(), bad] }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
  })
})
