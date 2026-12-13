'use client'

import type { InputOf, OperationName, OutputOf, PimaCoreClient, RunArgs } from '@pimacore/client'
import { operationMutation, operationQuery, pimacoreKey } from '@pimacore/ui-core'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PimaCoreOperations } from 'pimacore'
import * as React from 'react'

/**
 * The operations your server exposes. If you install only some modules,
 * narrow it, e.g. `LedgerOperations & PartiesOperations`, or add a pack's.
 */
export type Operations = PimaCoreOperations

const ClientContext = React.createContext<PimaCoreClient<Operations> | null>(null)

/** Makes the client available to the hooks below. Put it inside `QueryClientProvider`. */
export function PimaCoreProvider({
  client,
  children,
}: {
  client: PimaCoreClient<Operations>
  children: React.ReactNode
}) {
  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>
}

export function usePimaCoreClient(): PimaCoreClient<Operations> {
  const client = React.useContext(ClientContext)
  if (client === null) {
    throw new Error('usePimaCoreClient needs a <PimaCoreProvider client={…}> above it.')
  }
  return client
}

/** Run a query operation through TanStack Query: cached, deduplicated, refetched. */
export function useOperation<N extends OperationName<Operations, 'query'>>(
  name: N,
  ...args: RunArgs<InputOf<Operations, N>>
) {
  return useQuery(operationQuery(usePimaCoreClient(), name, ...args))
}

/**
 * Run a command. On success every PimaCore query is refetched, since a
 * command can change what any of them returns.
 */
export function useCommand<N extends OperationName<Operations, 'command'>>(
  name: N,
  options: {
    onSuccess?: (output: OutputOf<Operations, N>, input: InputOf<Operations, N>) => void
  } = {},
) {
  const queryClient = useQueryClient()
  return useMutation({
    ...operationMutation(usePimaCoreClient(), name),
    onSuccess: async (output, input) => {
      await queryClient.invalidateQueries({ queryKey: pimacoreKey })
      options.onSuccess?.(output, input)
    },
  })
}
