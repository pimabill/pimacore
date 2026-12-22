import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const lockfile = readFileSync(
  fileURLToPath(new URL('../../../pnpm-lock.yaml', import.meta.url)),
  'utf8',
)

function installedVersions(name: string): string[] {
  const found = new Set<string>()
  for (const line of lockfile.split(/\r?\n/)) {
    const entry = line.trim().replace(/^'|':?$|:$/g, '')
    if (!line.startsWith('  ') || line.startsWith('   ')) continue
    const at = entry.lastIndexOf('@')
    if (at <= 0 || entry.slice(0, at) !== name) continue
    const version = entry.slice(at + 1)
    if (/^[0-9]+[.][0-9]+[.][0-9]+$/.test(version)) found.add(version)
  }
  return [...found]
}

function atLeast(version: string, floor: string): boolean {
  const a = version.split('.').map(Number)
  const b = floor.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

// Releases below these floors have published advisories; the lockfile must never go back.
const floors = [
  { name: 'mysql2', floor: '3.25.0', advisory: 'GHSA-f763-mv98-7rv9' },
  { name: 'effect', floor: '3.22.1', advisory: 'GHSA-7589-6fvf-x4pw' },
] as const

describe('patched dependency floors', () => {
  for (const { name, floor, advisory } of floors) {
    it(`${name} is ${floor} or later everywhere (${advisory})`, () => {
      const versions = installedVersions(name)
      expect(versions.length).toBeGreaterThan(0)
      expect(versions.filter((version) => !atLeast(version, floor))).toEqual([])
    })
  }
})
