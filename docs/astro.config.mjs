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

export default defineConfig({
  site,
  base,
  integrations: [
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
            { label: 'Financial reports', slug: 'guides/reports' },
            { label: 'HTTP API', slug: 'guides/http-api' },
            { label: 'Typed client', slug: 'guides/client' },
            { label: 'Building interfaces', slug: 'guides/ui-core' },
            { label: 'Invoice builder and templates', slug: 'guides/invoices' },
            { label: 'Using Prisma', slug: 'guides/prisma' },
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
