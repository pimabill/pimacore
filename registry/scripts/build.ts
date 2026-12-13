/**
 * Writes registry.json and builds it with the shadcn CLI into the docs site's
 * public/r, so `npx shadcn add https://core.pimabill.com/r/<item>.json` works.
 * Our items refer to each other by URL, built from the same site and base as
 * the docs (PIMACORE_DOCS_SITE, PIMACORE_DOCS_BASE).
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const site = (process.env.PIMACORE_DOCS_SITE ?? 'https://core.pimabill.com').replace(/\/$/, '')
const base = (process.env.PIMACORE_DOCS_BASE ?? '/').replace(/\/$/, '')
const registryUrl = `${site}${base}/r`
const own = (name: string) => `${registryUrl}/${name}.json`

interface Item {
  name: string
  title: string
  description: string
  dependencies: string[]
  devDependencies?: string[]
  registryDependencies: string[]
  file?: string
}

const items: Item[] = [
  {
    name: 'money',
    title: 'Money',
    description: 'An exact amount, formatted for the locale, in tabular figures.',
    dependencies: ['@pimacore/core', '@pimacore/ui-core'],
    registryDependencies: [],
    file: 'money.tsx',
  },
  {
    name: 'money-input',
    title: 'Money input',
    description:
      'A text field for an amount: locale separators, the currency beside it, exact Money out.',
    dependencies: ['@pimacore/core', '@pimacore/ui-core'],
    registryDependencies: ['input'],
    file: 'money-input.tsx',
  },
  {
    name: 'statement-table',
    title: 'Statement table',
    description: 'Profit and loss or balance sheet as a table, accounts nested under their parent.',
    dependencies: ['@pimacore/core', '@pimacore/ui-core'],
    registryDependencies: ['table', own('money')],
    file: 'statement-table.tsx',
  },
  {
    name: 'aging-table',
    title: 'Aging table',
    description: 'Receivables or payables by party and days overdue.',
    dependencies: ['@pimacore/core', '@pimacore/ui-core'],
    registryDependencies: ['table', own('money')],
    file: 'aging-table.tsx',
  },
  {
    name: 'invoice-preview',
    title: 'Invoice preview',
    description:
      'A document exactly as it prints, themed, in an isolated frame with a print button.',
    dependencies: ['@pimacore/invoice', 'lucide-react'],
    registryDependencies: ['button'],
    file: 'invoice-preview.tsx',
  },
  {
    name: 'invoice-builder',
    title: 'Invoice builder',
    description:
      'An invoice form with live totals that match the server exactly, field-level issues, catalog items and taxes.',
    dependencies: ['@pimacore/invoice', 'lucide-react'],
    registryDependencies: [
      'button',
      'input',
      'label',
      'native-select',
      'textarea',
      own('money'),
      own('money-input'),
    ],
    file: 'invoice-builder.tsx',
  },
  {
    name: 'pimacore-provider',
    title: 'PimaCore provider and hooks',
    description:
      'PimaCoreProvider, useOperation and useCommand on TanStack Query, typed from your operations.',
    dependencies: ['@pimacore/client', '@pimacore/ui-core', '@tanstack/react-query'],
    devDependencies: ['pimacore'],
    registryDependencies: [],
    file: 'pimacore-provider.tsx',
  },
]

const all = {
  name: 'all',
  type: 'registry:item',
  title: 'All PimaCore components',
  description: 'Every PimaCore component and the provider.',
  registryDependencies: items.map((item) => own(item.name)),
}

const registry = {
  $schema: 'https://ui.shadcn.com/schema/registry.json',
  name: 'pimacore',
  homepage: `${site}${base}/guides/components/`,
  items: [
    ...items.map((item) => ({
      name: item.name,
      type: 'registry:component',
      title: item.title,
      description: item.description,
      dependencies: item.dependencies,
      ...(item.devDependencies ? { devDependencies: item.devDependencies } : {}),
      registryDependencies: item.registryDependencies,
      files: [
        {
          path: `src/components/pimacore/${item.file}`,
          type: 'registry:component',
          target: `components/pimacore/${item.file}`,
        },
      ],
    })),
    all,
  ],
}

writeFileSync(path.join(root, 'registry.json'), `${JSON.stringify(registry, null, 2)}\n`)
const output = path.resolve(root, '../docs/public/r')
// The package does not export its manifest; read it from where pnpm links it.
const manifest = path.join(root, 'node_modules', 'shadcn', 'package.json')
const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as {
  bin: string | Record<string, string>
}
const cli = path.resolve(path.dirname(manifest), typeof bin === 'string' ? bin : (bin.shadcn ?? ''))
execFileSync(process.execPath, [cli, 'build', 'registry.json', '--output', output], {
  cwd: root,
  stdio: 'inherit',
})
console.log(`Registry built into ${output} for ${registryUrl}`)
