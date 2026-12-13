import { DatabaseSync } from 'node:sqlite'
import { nodeSqliteExecutor } from 'pimacore'
import { runFlow } from './flow.ts'

await runFlow(`Node ${process.versions.node}`, nodeSqliteExecutor(new DatabaseSync(':memory:')))
