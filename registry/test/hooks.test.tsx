// @vitest-environment happy-dom-server
import { audit } from '@pimacore/audit'
import { createClient } from '@pimacore/client'
import { type Ctx, systemActor } from '@pimacore/core'
import { createHttpHandler } from '@pimacore/http'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import { bootErp, openSqlite } from '@pimacore/test-kit'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PimaCoreOperations } from 'pimacore'
import { afterEach, describe, expect, it } from 'vitest'
import { PimaCoreProvider, useCommand, useOperation } from '@/components/pimacore/pimacore-provider'

afterEach(cleanup)

function Customers() {
  const list = useOperation('parties.party.list')
  const create = useCommand('parties.party.create')
  return (
    <div>
      <ul>
        {(list.data ?? []).map((party) => (
          <li key={party.id}>{party.displayName}</li>
        ))}
      </ul>
      <p>{list.isSuccess ? `${list.data.length} customers` : 'loading'}</p>
      <button
        type="button"
        onClick={() => create.mutate({ kind: 'person', displayName: 'Grace', roles: ['customer'] })}
      >
        Add
      </button>
    </div>
  )
}

describe('PimaCore hooks', () => {
  it('queries, runs a command, and refetches what it changed', async () => {
    const db = openSqlite()
    const erp = await bootErp({ db, modules: [audit(), parties(), ledger()] })
    const handler = createHttpHandler(erp, {
      transaction: (work) => db.inTransaction(work),
      context: (): Ctx => ({
        tenantId: 't_hooks',
        actor: systemActor,
        permissions: new Set(['parties.read', 'parties.write']),
      }),
    })
    const client = createClient<PimaCoreOperations>({
      baseUrl: 'http://localhost',
      fetch: async (input, init) => handler(new Request(input, init)),
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    render(
      <QueryClientProvider client={queryClient}>
        <PimaCoreProvider client={client}>
          <Customers />
        </PimaCoreProvider>
      </QueryClientProvider>,
    )
    await screen.findByText('0 customers')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    })
    await waitFor(() => expect(screen.getByText('1 customers')).toBeTruthy())
    expect(screen.getByText('Grace')).toBeTruthy()
    queryClient.clear()
  })
})
