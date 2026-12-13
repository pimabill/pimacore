import { describe, expect, it } from 'vitest'
import { ErpError } from '../src/errors'
import { defineModule, type ModuleManifest, sortModules, validateModules } from '../src/module'

const noServices = {}

function module(id: string, extra: Partial<ModuleManifest> = {}): ModuleManifest {
  return defineModule({ id, version: '0.0.0', services: noServices, ...extra })
}

describe('module registry', () => {
  it('orders dependencies before dependants, stable within a rank', () => {
    const ordered = sortModules([
      module('documents', { dependsOn: ['ledger', 'parties'] }),
      module('ledger'),
      module('parties'),
      module('audit'),
    ])
    expect(ordered.map((entry) => entry.id)).toEqual(['ledger', 'parties', 'audit', 'documents'])
  })

  it('rejects a dependency cycle', () => {
    expect(() =>
      sortModules([module('a', { dependsOn: ['b'] }), module('b', { dependsOn: ['a'] })]),
    ).toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
  })

  it('rejects a missing dependency', () => {
    expect(() => sortModules([module('documents', { dependsOn: ['ledger'] })])).toThrow(ErpError)
  })

  it('rejects duplicate module ids', () => {
    expect(() => sortModules([module('ledger'), module('ledger')])).toThrow(ErpError)
  })

  it('rejects a table owned by two modules', () => {
    expect(() =>
      validateModules([
        module('a', { tables: [{ name: 'shared', tenantScoped: true }] }),
        module('b', { tables: [{ name: 'shared', tenantScoped: true }] }),
      ]),
    ).toThrowError(expect.objectContaining({ code: 'MODULE_INVALID' }))
  })

  it('rejects a listener with no emitter', () => {
    expect(() =>
      validateModules([module('documents', { listensTo: ['payment.allocated'] })]),
    ).toThrow(ErpError)
  })

  it('accepts a wired event graph', () => {
    expect(() =>
      validateModules([
        module('payments', { emits: ['payment.allocated'] }),
        module('documents', { listensTo: ['payment.allocated'] }),
      ]),
    ).not.toThrow()
  })
})
