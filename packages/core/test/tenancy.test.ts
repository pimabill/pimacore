import { describe, expect, it } from 'vitest'
import { type Ctx, ErpError, inSchema, type SqlExecutor, systemActor } from '../src/index'

const executor: SqlExecutor = {
  dialect: 'postgres',
  query: async () => [],
  execute: async () => ({ affected: 0 }),
}

const ctx = (tenantId: string): Ctx => ({ tenantId, actor: systemActor, permissions: new Set() })

describe('inSchema', () => {
  it('places every tenant in the named schema on the given executor', async () => {
    const router = inSchema(executor, 'pimacore')
    expect(await router.resolve(ctx('t_a'))).toEqual({
      tenantId: 't_a',
      executor,
      schema: 'pimacore',
    })
    expect(await router.resolve(ctx('t_b'))).toMatchObject({ tenantId: 't_b', schema: 'pimacore' })
  })

  it('refuses a schema name that would need quoting', () => {
    expect(() => inSchema(executor, 'erp"; drop table x; --')).toThrow(ErpError)
    expect(() => inSchema(executor, '1erp')).toThrow(ErpError)
    expect(() => inSchema(executor, '')).toThrow(ErpError)
  })
})
