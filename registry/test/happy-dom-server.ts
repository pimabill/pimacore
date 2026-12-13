import { builtinEnvironments, type Environment } from 'vitest/runtime'

/**
 * happy-dom, transformed as server code: the hook tests render React and boot an
 * in-process server that opens SQLite through Node built-ins.
 */
const environment: Environment = {
  ...builtinEnvironments['happy-dom'],
  name: 'happy-dom-server',
  viteEnvironment: 'ssr',
}

export default environment
