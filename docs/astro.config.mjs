import { fileURLToPath } from 'node:url'
import react from '@astrojs/react'
import starlight from '@astrojs/starlight'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'astro/config'
import starlightTypeDoc, { typeDocSidebarGroup } from 'starlight-typedoc'

const repo = 'https://github.com/pimabill/pimacore'

// Served at the root of core.pimabill.com. For a preview elsewhere, such as
// a fork's GitHub Pages, set PIMACORE_DOCS_SITE and PIMACORE_DOCS_BASE (e.g.
// /pimacore). Astro prefixes root-relative content links with `base`.
const site = process.env.PIMACORE_DOCS_SITE ?? 'https://core.pimabill.com'
const base = process.env.PIMACORE_DOCS_BASE ?? '/'

// Packages documented in the API reference. The umbrella re-exports these,
// so it is not listed separately.
const apiPackages = [
  'core',
  'storage',
  'ledger',
  'documents',
  'payments',
  'inventory',
  'manufacturing',
  'approvals',
  'parties',
  'catalog',
  'settings',
  'audit',
  'fields',
  'http',
  'client',
  'ui-core',
  'invoice',
  'testing',
]

const siteUrl = `${site}${base === '/' ? '' : base}`
const description =
  'Embedded double-entry ledger, invoicing, payments, approvals and audit trail for TypeScript and Node.js. Runs inside your PostgreSQL, MySQL or SQLite transaction.'

// Structured data so search engines understand what the site is about.
const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareSourceCode',
  name: 'PimaCore',
  description,
  codeRepository: repo,
  programmingLanguage: 'TypeScript',
  runtimePlatform: 'Node.js',
  license: 'https://www.apache.org/licenses/LICENSE-2.0',
  url: siteUrl,
}

// The landing page's component showcase runs the registry's components and
// the packages from source, so the site never needs a package build first.
const fromRoot = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url))
const pimacorePackages = ['core', 'client', 'ui-core', 'invoice']

export default defineConfig({
  site,
  base,
  vite: {
    plugins: [tailwindcss()],
    resolve: {
      alias: [
        { find: /^@\//, replacement: `${fromRoot('registry/src')}/` },
        ...pimacorePackages.map((name) => ({
          find: `@pimacore/${name}`,
          replacement: fromRoot(`packages/${name}/src/index.ts`),
        })),
      ],
      dedupe: ['react', 'react-dom'],
    },
  },
  integrations: [
    react(),
    starlight({
      title: 'PimaCore',
      description,
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: `${siteUrl}/og.png` } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: `${siteUrl}/og.png` } },
        { tag: 'script', attrs: { type: 'application/ld+json' }, content: JSON.stringify(jsonLd) },
      ],
      logo: { src: './src/assets/logo.svg' },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/theme.css'],
      components: { ThemeProvider: './src/components/docs/ThemeProvider.astro' },
      expressiveCode: {
        themes: ['github-dark-default', 'github-light-default'],
        styleOverrides: {
          borderRadius: '9px',
          borderColor: 'var(--sl-color-hairline)',
          codeFontFamily: 'var(--sl-font-mono)',
          uiFontFamily: 'var(--sl-font)',
          frames: { shadowColor: 'transparent', terminalTitlebarDotsOpacity: '0' },
        },
      },
      social: [{ icon: 'github', label: 'GitHub', href: repo }],
      editLink: { baseUrl: `${repo}/edit/main/docs/` },
      lastUpdated: true,
      plugins: [
        starlightTypeDoc({
          entryPoints: apiPackages.map((name) => `../packages/${name}/src/index.ts`),
          tsconfig: './tsconfig.typedoc.json',
          output: 'reference/api',
          sidebar: { label: 'API', collapsed: true },
          typeDoc: {
            excludePrivate: true,
            excludeInternal: true,
            excludeScopesInPaths: true,
            readme: './api-intro.md',
            gitRevision: 'main',
            sourceLinkTemplate: `${repo}/blob/{gitRevision}/{path}#L{line}`,
          },
        }),
      ],
      sidebar: [
        {
          label: 'Start here',
          items: [
            { label: 'Introduction', slug: 'start/introduction' },
            { label: 'Installation', slug: 'start/installation' },
            { label: 'Quickstart', slug: 'start/quickstart' },
          ],
        },
        {
          label: 'Concepts',
          items: [
            { label: 'Your transaction', slug: 'concepts/transactions' },
            { label: 'Commands and audit', slug: 'concepts/commands' },
            { label: 'Events and the outbox', slug: 'concepts/events' },
            { label: 'Money', slug: 'concepts/money' },
            { label: 'Tenancy', slug: 'concepts/tenancy' },
            { label: 'Migrations and profiles', slug: 'concepts/migrations' },
            { label: 'Errors', slug: 'concepts/errors' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'Writing a pack', slug: 'guides/writing-a-pack' },
            { label: 'Documents', slug: 'guides/documents' },
            { label: 'Financial reports', slug: 'guides/reports' },
            { label: 'Inventory', slug: 'guides/inventory' },
            { label: 'Selling past stock', slug: 'guides/inventory-offline-sales' },
            { label: 'Bills of materials and production', slug: 'guides/manufacturing' },
            { label: 'HTTP API', slug: 'guides/http-api' },
            { label: 'Typed client', slug: 'guides/client' },
            { label: 'Components', slug: 'guides/components' },
            { label: 'Building interfaces', slug: 'guides/ui-core' },
            { label: 'Invoice builder and templates', slug: 'guides/invoices' },
            { label: 'Using Prisma', slug: 'guides/prisma' },
            { label: 'Using Drizzle', slug: 'guides/drizzle' },
            { label: 'Writing an adapter', slug: 'guides/writing-an-adapter' },
            { label: 'Working with AI agents', slug: 'guides/ai-agents' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Packages', slug: 'reference/packages' },
            { label: 'Conformance', slug: 'reference/conformance' },
            typeDocSidebarGroup,
          ],
        },
      ],
    }),
  ],
})
