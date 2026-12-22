import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const here = path.dirname(fileURLToPath(import.meta.url))

const packages = [
  'core',
  'storage',
  'audit',
  'fields',
  'ledger',
  'parties',
  'catalog',
  'documents',
  'payments',
  'inventory',
  'manufacturing',
  'approvals',
  'settings',
  'http',
  'client',
  'ui-core',
  'invoice',
  'testing',
  'test-kit',
  'pimacore',
] as const

const alias = {
  // Subpath entries first: an alias also matches the paths under it.
  '@pimacore/storage/drizzle': path.resolve(here, 'packages/storage/src/drizzle.ts'),
  ...Object.fromEntries(
    packages.map((name) => [
      `@pimacore/${name}`,
      path.resolve(here, `packages/${name}/src/index.ts`),
    ]),
  ),
  // The registry's components import each other the way an app's do.
  '@/': `${path.resolve(here, 'registry/src')}/`,
  // happy-dom for tests that also run server code (see the file).
  'vitest-environment-happy-dom-server': path.resolve(here, 'registry/test/happy-dom-server.ts'),
  // The umbrella package, as integrations import it.
  pimacore: path.resolve(here, 'packages/pimacore/src/index.ts'),
}

export default defineConfig({
  resolve: { alias },
  test: {
    environment: 'node',
    include: [
      'test/readme-snippets/**/*.test.ts',
      'packages/*/test/**/*.test.ts',
      'integrations/*/test/**/*.test.ts',
      'packages/*/src/**/*.test.ts',
      'scripts/**/*.test.ts',
      'registry/test/**/*.test.tsx',
    ],
    globals: false,
    // Integration tests migrate a full schema per boot; under parallel load the
    // 5 s default flakes, especially on CI runners.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['test/readme-snippets/**/*.test.ts', 'packages/*/src/**/*.ts'],
      exclude: ['**/index.ts'],
    },
  },
})
