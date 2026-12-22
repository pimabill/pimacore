/**
 * Every published package has a README that npm shows on its page. Fail when
 * one is missing, lacks its Install or Quick start section, or when its
 * quick-start code is not the code that `test/readme-snippets/<package>.test.ts`
 * runs, so a change to the API breaks a test instead of a README.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface ReadmeProblem {
  readonly pkg: string
  readonly message: string
}

const SNIPPET = /\/\/ snippet:start\n([\s\S]*?)\n\/\/ snippet:end/
const CODE_BLOCK = /```ts\n([\s\S]*?)\n```/

/** The text under a `## <title>` heading, up to the next `## ` heading. */
function section(markdown: string, title: string): string | undefined {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start === -1) return undefined
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => line.startsWith('## '))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

export function checkReadmes(root: string): ReadmeProblem[] {
  const problems: ReadmeProblem[] = []
  const packages = join(root, 'packages')
  for (const dir of readdirSync(packages).sort()) {
    const manifestPath = join(packages, dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name: string
      private?: boolean
    }
    if (manifest.private === true) continue
    const fail = (message: string): void => {
      problems.push({ pkg: manifest.name, message })
    }

    const readmePath = join(packages, dir, 'README.md')
    if (!existsSync(readmePath)) {
      fail(`packages/${dir}/README.md is missing. Add one with Install and Quick start sections.`)
      continue
    }
    const readme = readFileSync(readmePath, 'utf8')
    if (section(readme, 'Install') === undefined) {
      fail(`packages/${dir}/README.md has no "## Install" section.`)
    }
    const quickStart = section(readme, 'Quick start')
    if (quickStart === undefined) {
      fail(`packages/${dir}/README.md has no "## Quick start" section.`)
      continue
    }
    const code = CODE_BLOCK.exec(quickStart)?.[1]
    if (code === undefined) {
      fail(`The Quick start of packages/${dir}/README.md has no \`\`\`ts code block.`)
      continue
    }
    const testPath = join(root, 'test', 'readme-snippets', `${dir}.test.ts`)
    if (!existsSync(testPath)) {
      fail(
        `test/readme-snippets/${dir}.test.ts is missing. Put the Quick start code between "// snippet:start" and "// snippet:end" there.`,
      )
      continue
    }
    const tested = SNIPPET.exec(readFileSync(testPath, 'utf8'))?.[1]
    if (tested === undefined) {
      fail(
        `test/readme-snippets/${dir}.test.ts has no "// snippet:start" … "// snippet:end" block.`,
      )
    } else if (tested.trim() !== code.trim()) {
      fail(
        `The Quick start of packages/${dir}/README.md differs from the code in test/readme-snippets/${dir}.test.ts. Make them the same.`,
      )
    }
  }
  return problems
}

if (
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].replaceAll('\\', '/'))
) {
  const problems = checkReadmes(join(import.meta.dirname, '..'))
  for (const problem of problems) console.error(`FAIL  ${problem.pkg}: ${problem.message}`)
  if (problems.length > 0) process.exit(1)
  console.log('ok    every published package has a README with Install and a tested Quick start')
}
