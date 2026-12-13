import { DatabaseSync } from 'node:sqlite'
import { nodeSqliteExecutor } from 'pimacore'
import { runFlow } from './flow.ts'

await runFlow(`Deno ${Deno.version.deno}`, nodeSqliteExecutor(new DatabaseSync(':memory:')))
