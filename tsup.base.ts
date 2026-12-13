import type { Options } from 'tsup'

/**
 * One build shape for every package: ESM + CJS, declarations, sourcemaps.
 * Workspace packages are externalised automatically from `package.json`.
 * Built for any ES2023 runtime (Node, Deno, Bun, Workers, browsers); `node:`
 * specifiers are kept as written, since Deno requires them.
 */
export function baseConfig(name: string): Options {
  return {
    name,
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    target: 'es2023',
    platform: 'node',
    removeNodeProtocol: false,
    dts: true,
    sourcemap: true,
    clean: true,
    treeshake: true,
    splitting: false,
    minify: false,
    outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
  }
}
