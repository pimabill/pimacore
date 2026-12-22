# @pimacore/fields

Custom fields on any PimaCore record: define a typed field once, then store validated values for each record.

## Install

```bash
pnpm add @pimacore/fields
```

Apps normally install `pimacore`. Its `createErp` installs `fields()` for you. Install `@pimacore/fields` on its own for a pack that needs its types.

## Quick start

```ts
import { DatabaseSync } from 'node:sqlite'
import { createErp, ctx, nodeSqliteExecutor } from 'pimacore'
import { expect, it } from 'vitest'

const erp = await createErp({
  db: nodeSqliteExecutor(new DatabaseSync(':memory:')),
  modules: [],
})
await erp.migrate()

const me = ctx({
  actor: { id: 'u_1', type: 'user' },
  permissions: ['fields.read', 'fields.write', 'fields.define'],
})

await erp.fields.defineField(me, {
  entityType: 'party',
  key: 'loyalty_tier',
  label: 'Loyalty tier',
  type: 'enum',
  options: ['bronze', 'silver', 'gold'],
})

await erp.fields.setValues(me, 'party', 'party-1', { loyalty_tier: 'gold' })
const values = await erp.fields.getValues(me, 'party', 'party-1')
```

## What it does

- **Definitions**: `defineField` names a field for an entity type, such as `party` or `document`, with a key, a label and a type: `text`, `longtext`, `number`, `boolean`, `date`, `enum` or `party`.
- **Rules**: a field can be required, limited in length, or restricted to a list of options. A value of the wrong type is refused with `INVALID_INPUT`.
- **Values**: `setValues` stores values for one record, and `getValues` reads them back. Both are permission-checked.
- **Audited**: defining a field and changing its values are audited like every other change.
- **`listDefinitions`**: the fields defined for an entity type, for building forms.

## Works with

Any record. Values are keyed by an entity type and an id, so they work with parties, documents, items and your own tables. `fields()` is installed by the `pimacore` umbrella.

## Links

- [Packages](https://core.pimabill.com/reference/packages/)
- [API reference](https://core.pimabill.com/reference/api/fields/readme/)
- [Source](https://github.com/pimabill/pimacore/tree/main/packages/fields)
- Licence: Apache-2.0
