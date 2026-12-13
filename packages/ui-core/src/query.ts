import type {
  InputOf,
  OperationMap,
  OperationName,
  OutputOf,
  PimaCoreClient,
  RunArgs,
} from '@pimacore/client'
import { encode } from '@pimacore/client'

/** The prefix of every PimaCore query key. Invalidate it after a command. */
export const pimacoreKey = ['pimacore'] as const

/** Query key for one operation and input: `['pimacore', name, input]`. */
export function operationKey<N extends string>(
  name: N,
  input?: unknown,
): readonly ['pimacore', N, unknown] {
  // Through JSON so Money and bigint make stable, serialisable keys.
  return ['pimacore', name, JSON.parse(encode(input ?? {})) as unknown]
}

export interface OperationQueryOptions<T> {
  readonly queryKey: readonly ['pimacore', string, unknown]
  readonly queryFn: (context: { readonly signal?: AbortSignal }) => Promise<T>
}

/**
 * Options for a query operation, in the shape TanStack Query (React, Vue,
 * Solid, Svelte, Angular) takes: `useQuery(operationQuery(client, name, input))`.
 * Plain objects: TanStack Query is not a dependency.
 */
export function operationQuery<Ops extends OperationMap, N extends OperationName<Ops, 'query'>>(
  client: PimaCoreClient<Ops>,
  name: N,
  ...args: RunArgs<InputOf<Ops, N>>
): OperationQueryOptions<OutputOf<Ops, N>> {
  const [input] = args
  return {
    queryKey: operationKey(name, input),
    queryFn: ({ signal }) =>
      client.run(name, ...([input, { signal }] as unknown as RunArgs<InputOf<Ops, N>>)),
  }
}

export interface OperationMutationOptions<I, T> {
  readonly mutationKey: readonly ['pimacore', string]
  readonly mutationFn: (input: I) => Promise<T>
}

/**
 * Options for a command, for TanStack Query's `useMutation`. A command can
 * change what any query returns (posting a document moves ledger balances),
 * so invalidate `pimacoreKey` when it succeeds.
 */
export function operationMutation<
  Ops extends OperationMap,
  N extends OperationName<Ops, 'command'>,
>(
  client: PimaCoreClient<Ops>,
  name: N,
): OperationMutationOptions<InputOf<Ops, N>, OutputOf<Ops, N>> {
  return {
    mutationKey: ['pimacore', name],
    mutationFn: (input) => client.run(name, ...([input] as unknown as RunArgs<InputOf<Ops, N>>)),
  }
}
