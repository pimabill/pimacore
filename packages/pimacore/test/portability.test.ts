import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const packages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Tools that only run where files can be read: the vector runner and test helpers.
const nodeOnly = new Set(['testing', 'test-kit'])

const forbidden: readonly [RegExp, string][] = [
  [/from ['"]node:/, 'a node: import'],
  [/from ['"](fs|path|crypto|os|url|util|buffer|stream)(\/[a-z]+)?['"]/, 'a Node built-in import'],
  [/\bBuffer\./, 'Buffer'],
  [/\bprocess\.(env|versions|hrtime|nextTick|cwd)\b/, 'process'],
  [/\bsetImmediate\(/, 'setImmediate'],
]

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sources(full)
    return entry.name.endsWith('.ts') ? [full] : []
  })
}

describe('runtime portability', () => {
  it('keeps every runtime package free of Node-only APIs', () => {
    const found: string[] = []
    for (const name of readdirSync(packages)) {
      if (nodeOnly.has(name)) continue
      const src = path.join(packages, name, 'src')
      let files: string[]
      try {
        files = sources(src)
      } catch {
        continue
      }
      for (const file of files) {
        const text = readFileSync(file, 'utf8')
        for (const [pattern, what] of forbidden) {
          if (pattern.test(text)) found.push(`${path.relative(packages, file)}: ${what}`)
        }
      }
    }
    expect(found).toEqual([])
  })
})
