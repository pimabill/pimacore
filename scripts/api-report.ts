import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * `pnpm api:report` records the public surface in api-report.json: the
 * runtime exports of every published package, and every operation that
 * `erp.describe()` lists with its permission and input schema (what HTTP,
 * RPC and agent callers depend on). `--check` fails when the surface
 * differs from the recorded one, so changes to it are deliberate and
 * reviewed. Type-only exports are checked by typecheck and the docs build.
 */

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const reportPath = path.join(root, 'api-report.json')

interface Report {
  readonly packages: Record<string, string[]>
  readonly operations: unknown[]
}

async function build(): Promise<Report> {
  const packages: Record<string, string[]> = {}
  const dirs = readdirSync(path.join(root, 'packages')).sort()
  for (const dir of dirs) {
    const manifest = JSON.parse(
      readFileSync(path.join(root, 'packages', dir, 'package.json'), 'utf8'),
    ) as {
      name: string
      private?: boolean
      exports?: Record<string, unknown>
    }
    if (manifest.private === true) continue
    // The main entry, then each subpath export (`./drizzle` is src/drizzle.ts).
    const subpaths = Object.keys(manifest.exports ?? {}).filter((key) => key.startsWith('./'))
    for (const [name, file] of [
      [manifest.name, 'index'],
      ...subpaths.map((key) => [`${manifest.name}/${key.slice(2)}`, key.slice(2)]),
    ] as const) {
      const entry = pathToFileURL(path.join(root, 'packages', dir, 'src', `${file}.ts`)).href
      const mod = (await import(entry)) as Record<string, unknown>
      packages[name] = Object.keys(mod)
        .sort()
        .map((key) => `${key}: ${typeof mod[key]}`)
    }
  }

  const umbrella = (await import(
    pathToFileURL(path.join(root, 'packages', 'pimacore', 'src', 'index.ts')).href
  )) as typeof import('../packages/pimacore/src/index')
  const erp = await umbrella.createErp({
    db: umbrella.nodeSqliteExecutor(new DatabaseSync(':memory:') as never),
    modules: [
      umbrella.ledger(),
      umbrella.parties(),
      umbrella.catalog(),
      umbrella.approvals(),
      umbrella.documents(),
      umbrella.payments(),
      umbrella.settings(),
      umbrella.inventory(),
    ],
  })
  return { packages, operations: [...erp.describe().operations] }
}

const current = await build()
const serialised = `${JSON.stringify(current, null, 2)}\n`

if (!process.argv.includes('--check')) {
  writeFileSync(reportPath, serialised, 'utf8')
  console.log(`Wrote ${reportPath}.`)
  process.exit(0)
}

if (!existsSync(reportPath)) {
  console.error('api-report.json is missing. Run pnpm api:report and commit it.')
  process.exit(1)
}
const recorded = JSON.parse(readFileSync(reportPath, 'utf8')) as Report
if (JSON.stringify(recorded) === JSON.stringify(current)) {
  console.log('api-report.json is up to date.')
  process.exit(0)
}

const lines = (report: Report): Set<string> =>
  new Set([
    ...Object.entries(report.packages).flatMap(([name, exports]) =>
      exports.map((entry) => `${name} export ${entry}`),
    ),
    ...report.operations.map((operation) => `operation ${JSON.stringify(operation)}`),
  ])
const before = lines(recorded)
const after = lines(current)
console.error('The public API differs from api-report.json:')
for (const line of before) if (!after.has(line)) console.error(`  - ${line.slice(0, 300)}`)
for (const line of after) if (!before.has(line)) console.error(`  + ${line.slice(0, 300)}`)
console.error(
  'If the change is intended, run pnpm api:report, commit api-report.json and add a changeset.',
)
process.exit(1)
