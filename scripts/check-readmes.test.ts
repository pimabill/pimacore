import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkReadmes } from './check-readmes-lib'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const code = "import { x } from 'pimacore'\nawait x()"

interface Fixture {
  readonly readme?: string
  readonly test?: string
  readonly private?: boolean
}

function repo(fixture: Fixture): string {
  const root = mkdtempSync(join(tmpdir(), 'pimacore-readmes-'))
  roots.push(root)
  const dir = join(root, 'packages', 'thing')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: '@pimacore/thing',
      ...(fixture.private === true ? { private: true } : {}),
    }),
  )
  if (fixture.readme !== undefined) writeFileSync(join(dir, 'README.md'), fixture.readme)
  if (fixture.test !== undefined) {
    mkdirSync(join(root, 'test', 'readme-snippets'), { recursive: true })
    writeFileSync(join(root, 'test', 'readme-snippets', 'thing.test.ts'), fixture.test)
  }
  return root
}

const readme = (body: string): string => `# @pimacore/thing\n\n${body}`
const good = readme(
  `## Install\n\n\`\`\`bash\npnpm add x\n\`\`\`\n\n## Quick start\n\n\`\`\`ts\n${code}\n\`\`\`\n\n## What it does\n\nThings.\n`,
)
const test = `import { it } from 'vitest'\n\n// snippet:start\n${code}\n// snippet:end\n\nit('x', () => {})\n`

describe('checkReadmes', () => {
  it('accepts a README whose quick start is the tested snippet', () => {
    expect(checkReadmes(repo({ readme: good, test }))).toEqual([])
  })

  it('fails a published package with no README', () => {
    const problems = checkReadmes(repo({}))
    expect(problems).toHaveLength(1)
    expect(problems[0]?.message).toContain('README.md is missing')
  })

  it('skips a private package', () => {
    expect(checkReadmes(repo({ private: true }))).toEqual([])
  })

  it('fails a README without an Install section', () => {
    const problems = checkReadmes(repo({ readme: good.replace('## Install', '## Setup'), test }))
    expect(problems.map((problem) => problem.message)).toEqual([
      expect.stringContaining('no "## Install" section'),
    ])
  })

  it('fails a README without a Quick start section', () => {
    const problems = checkReadmes(
      repo({ readme: good.replace('## Quick start', '## Usage'), test }),
    )
    expect(problems.map((problem) => problem.message)).toEqual([
      expect.stringContaining('no "## Quick start" section'),
    ])
  })

  it('fails a quick start with no code', () => {
    const problems = checkReadmes(
      repo({ readme: readme('## Install\n\nx\n\n## Quick start\n\nSee the docs.\n'), test }),
    )
    expect(problems[0]?.message).toContain('no ```ts code block')
  })

  it('fails when no test holds the snippet', () => {
    expect(checkReadmes(repo({ readme: good }))[0]?.message).toContain('thing.test.ts is missing')
    expect(checkReadmes(repo({ readme: good, test: 'it("x", () => {})' }))[0]?.message).toContain(
      'has no "// snippet:start"',
    )
  })

  it('fails when the README and the tested snippet differ', () => {
    const problems = checkReadmes(
      repo({ readme: good, test: test.replace('await x()', 'await y()') }),
    )
    expect(problems[0]?.message).toContain('differs from the code')
  })

  it('passes for this repository', () => {
    expect(checkReadmes(join(import.meta.dirname, '..'))).toEqual([])
  })
})
