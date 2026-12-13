import { getCollection } from 'astro:content'

/** Hand-written guides, in reading order. The generated API reference is left out on purpose. */
const SECTIONS = [
  { title: 'Start here', prefix: 'start/' },
  { title: 'Concepts', prefix: 'concepts/' },
  { title: 'Guides', prefix: 'guides/' },
  { title: 'Reference', prefix: 'reference/' },
] as const

const ORDER = [
  'start/introduction',
  'start/installation',
  'start/quickstart',
  'concepts/transactions',
  'concepts/commands',
  'concepts/events',
  'concepts/money',
  'concepts/tenancy',
  'concepts/migrations',
  'concepts/errors',
]

export const SUMMARY =
  'PimaCore is an embedded business core for TypeScript and Node.js: a double-entry ledger, invoices and bills, payments, approvals, parties, catalog, settings, custom fields and a tamper-evident audit trail. It is a library, not a service: it writes to tables in the host application’s own PostgreSQL, MySQL or SQLite database, inside transactions the host owns.'

export const ESSENTIALS = [
  'Inside a transaction, call PimaCore through `erp.withTx(executor)` with the same client the transaction uses.',
  'Money is the `Money` class (bigint minor units). Never use JavaScript numbers for amounts; quantities are decimal strings.',
  'Writes that can race take an `idempotencyKey`; reuse the same key when retrying.',
  'Errors are `ErpError` with a stable `code`, a `fix` hint and a `retryable` flag. Retry the whole host transaction only when `retryable` is true.',
  'Every call takes a `ctx` with actor, tenantId and permissions.',
  'Every operation is a command or query listed by `erp.describe().operations` with a JSON Schema; run it by name with `erp.execute(name, ctx, input)`. Skip operations marked `internal`.',
  'A document covered by an approval rule posts only after `documents.document.approve` (a different user than the submitter); otherwise posting fails with `APPROVAL_REQUIRED`.',
  "`erp.verify(ctx)` runs every module's consistency check.",
]

export async function guidePages() {
  const docs = await getCollection(
    'docs',
    (entry) => !entry.id.startsWith('reference/api') && entry.id !== 'index',
  )
  const rank = (id: string) => {
    const index = ORDER.indexOf(id)
    return index === -1 ? ORDER.length : index
  }
  return docs.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id))
}

export function sectionsOf(pages: Awaited<ReturnType<typeof guidePages>>) {
  return SECTIONS.map((section) => ({
    title: section.title,
    pages: pages.filter((page) => page.id.startsWith(section.prefix)),
  })).filter((section) => section.pages.length > 0)
}

/**
 * Page source as plain Markdown: drops MDX `import` lines and component tags
 * such as `<Steps>`, keeping their content. Code fences are left untouched.
 */
export function plainMarkdown(body: string): string {
  let fence: string | undefined
  const out: string[] = []
  for (const line of body.split('\n')) {
    const marker = /^\s*(```+|~~~+)/.exec(line)?.[1]
    if (marker !== undefined) {
      if (fence === undefined) fence = marker
      else if (marker.startsWith(fence)) fence = undefined
      out.push(line)
      continue
    }
    if (fence === undefined) {
      if (/^import\s.+\sfrom\s+['"][^'"]+['"];?\s*$/.test(line)) continue
      if (/^\s*<\/?[A-Z][\w.]*(\s[^>]*)?\/?>\s*$/.test(line)) continue
    }
    out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
}
