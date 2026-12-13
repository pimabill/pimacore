import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compareMigrationLock,
  computeMigrationLock,
  type MigrationLock,
} from './migration-lock-lib'

/**
 * `pnpm migrations:lock` records new migration steps in migrations.lock.json.
 * It refuses when published history changed: write a new step
 * instead. `--check` only verifies (CI); `--reset` rewrites the whole lock
 * and is allowed only before the first release.
 */

const lockPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations.lock.json',
)
const args = new Set(process.argv.slice(2))
const current = computeMigrationLock()

function write(lock: MigrationLock): void {
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
}

if (args.has('--reset') || !existsSync(lockPath)) {
  write(current)
  console.log(`Wrote ${lockPath} from scratch.`)
  process.exit(0)
}

const locked = JSON.parse(readFileSync(lockPath, 'utf8')) as MigrationLock
const { violations, pending } = compareMigrationLock(locked, current)

if (violations.length > 0) {
  console.error('Published migration history changed:')
  for (const violation of violations) console.error(`  - ${violation}`)
  console.error(
    'Restore the original steps and express the change as a new step. Before the first release only, `pnpm migrations:lock --reset` rewrites the lock.',
  )
  process.exit(1)
}

if (pending.length === 0) {
  console.log('migrations.lock.json is up to date.')
  process.exit(0)
}

if (args.has('--check')) {
  console.error('migrations.lock.json is missing steps; run pnpm migrations:lock:')
  for (const line of pending) console.error(`  - ${line}`)
  process.exit(1)
}

write(current)
console.log('Recorded:')
for (const line of pending) console.log(`  - ${line}`)
