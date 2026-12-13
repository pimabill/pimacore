import type { Options } from 'tsup'

/**
 * One build shape for every package: ESM + CJS, declarations, sourcemaps.
 * Workspace packages are externalised automatically from `package.json`.
 */
export function baseConfig(name: string): Options {
  return {
    name,
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    target: 'node20',
    platform: 'node',
    dts: true,
    sourcemap: true,
    clean: true,
    treeshake: true,
    splitting: false,
    minify: false,
    outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
  }
}
