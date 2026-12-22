/** Fail when a published package's README is missing or out of step with its tested quick start. */
import { join } from 'node:path'
import { checkReadmes } from './check-readmes-lib'

const problems = checkReadmes(join(import.meta.dirname, '..'))
for (const problem of problems) console.error(`FAIL  ${problem.pkg}: ${problem.message}`)
if (problems.length > 0) process.exit(1)
console.log('ok    every published package has a README with Install and a tested Quick start')
