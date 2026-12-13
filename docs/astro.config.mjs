import starlight from '@astrojs/starlight'
import { defineConfig } from 'astro/config'
import starlightTypeDoc, { typeDocSidebarGroup } from 'starlight-typedoc'

const repo = 'https://github.com/pimabill/pimacore'

// Served from GitHub Pages until a custom domain is ready. To move to a
// domain at its root, set PIMACORE_DOCS_SITE=https://<domain> and
// PIMACORE_DOCS_BASE=/ (and add public/CNAME). Astro prefixes root-relative
// content links with `base`, so pages link to /start/... either way.
const site = process.env.PIMACORE_DOCS_SITE ?? 'https://pimabill.github.io'
const base = process.env.PIMACORE_DOCS_BASE ?? '/pimacore'

// Packages documented in the API reference. The umbrella re-exports these,
// so it is not listed separately.
const apiPackages = [
  'core',
  'storage',
  'ledger',
  'documents',
  'payments',
  'approvals',
  'parties',
  'catalog',
  'settings',
  'audit',
  'fields',
  'testing',
]

export default defineConfig({
  site,
  base,
  integrations: [
    starlight({
      title: 'pimacore',
      description:
        'The business core your app shouldn’t rebuild: ledger, documents, payments, approvals and audit, embedded in your database and your transaction.',
      logo: { src: './src/assets/logo.svg' },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/theme.css'],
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
            { label: 'Writing an adapter', slug: 'guides/writing-an-adapter' },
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
