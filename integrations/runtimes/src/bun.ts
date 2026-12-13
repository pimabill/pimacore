import { Database } from 'bun:sqlite'
import { sqliteExecutor } from 'pimacore'
import { runFlow } from './flow.ts'

// safeIntegers keeps INTEGER columns as bigint, as PimaCore expects.
await runFlow(
  `Bun ${Bun.version}`,
  sqliteExecutor(new Database(':memory:', { safeIntegers: true })),
)
