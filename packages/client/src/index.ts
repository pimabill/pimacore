/**
 * A typed client for the PimaCore HTTP API, for browsers, React Native, edge
 * runtimes and Node.
 *
 * @module @pimacore/client
 */
export {
  type CallOptions,
  type ClientOptions,
  clientErrorCodes,
  createClient,
  type InputOf,
  type OperationMap,
  type OperationName,
  type OutputOf,
  type PimaCoreClient,
} from './client'
export { encode, revive, type Wire } from './wire'
