/**
 * Lint every published package as consumers will install it: publint for
 * package.json and file layout, arethetypeswrong for type resolution under
 * ESM, CommonJS and bundlers. Run after `pnpm build`.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', 'packages')
const failures: string[] = []
const bin = (name: string): string =>
  join(
    import.meta.dirname,
    '..',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? `${name}.cmd` : name,
  )

for (const dir of readdirSync(root).sort()) {
  const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as {
    name: string
    private?: boolean
  }
  if (manifest.private === true) continue
  const cwd = join(root, dir)
  for (const [tool, args] of [
    ['publint', ['--strict']],
    ['attw', ['--pack', '.', '--format', 'table-flipped']],
  ] as const) {
    try {
      execFileSync(bin(tool), [...args], {
        cwd,
        stdio: 'pipe',
        shell: process.platform === 'win32',
      })
      console.log(`ok    ${manifest.name} ${tool}`)
    } catch (error) {
      const output = error as { stdout?: Buffer; stderr?: Buffer }
      console.log(
        `FAIL  ${manifest.name} ${tool}\n${output.stdout?.toString() ?? ''}${output.stderr?.toString() ?? ''}`,
      )
      failures.push(`${manifest.name} (${tool})`)
    }
  }
}

if (failures.length > 0) {
  console.error(`\nPackage checks failed: ${failures.join(', ')}`)
  process.exit(1)
}
