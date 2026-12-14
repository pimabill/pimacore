import { baseConfig } from '../../tsup.base'

export default {
  ...baseConfig('@pimacore/storage'),
  // The Drizzle executor is its own entry, so only apps that import it need drizzle-orm.
  entry: ['src/index.ts', 'src/drizzle.ts'],
}
