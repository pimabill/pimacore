import {
  type Ctx,
  ErpError,
  knownErrorCodes,
  type ModuleRuntime,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  shareLock,
  toBigIntValue,
  toBoolValue,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import type { Bom, BomLine } from './types'

/** Typed access to the manufacturing tables for one tenant. Not part of the public API. */

export interface BomRow {
  tenant_id: string
  id: string
  item_id: string
  version: bigint
  output_quantity: string
  active: boolean
  created_at: string
}

export interface BomLineRow {
  tenant_id: string
  id: string
  bom_id: string
  position: bigint
  component_item_id: string
  quantity: string
  unit: string | null
  base_quantity: string
  scrap_percent: string
}

export interface ManufacturingDatabase {
  mfg_bom_lock: { tenant_id: string }
  mfg_bom: BomRow
  mfg_bom_line: BomLineRow
}

export function rowToBom(row: BomRow, lines: readonly BomLineRow[]): Bom {
  return {
    id: row.id,
    itemId: row.item_id,
    version: Number(toBigIntValue(row.version)),
    outputQuantity: row.output_quantity,
    active: toBoolValue(row.active),
    createdAt: toNullableIso(row.created_at) ?? row.created_at,
    lines: [...lines]
      .sort((a, b) => Number(toBigIntValue(a.position) - toBigIntValue(b.position)))
      .map(
        (line): BomLine => ({
          position: Number(toBigIntValue(line.position)),
          componentItemId: line.component_item_id,
          quantity: line.quantity,
          unit: toNullableString(line.unit),
          baseQuantity: line.base_quantity,
          scrapPercent: line.scrap_percent,
        }),
      ),
  }
}

export class ManufacturingStore {
  readonly db: Kysely<ManufacturingDatabase>
  readonly tenantId: string
  readonly executor: SqlExecutor
  readonly runtime: ModuleRuntime

  constructor(
    db: Kysely<ManufacturingDatabase>,
    tenantId: string,
    executor: SqlExecutor,
    runtime: ModuleRuntime,
  ) {
    this.db = db
    this.tenantId = tenantId
    this.executor = executor
    this.runtime = runtime
  }

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<ManufacturingStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new ManufacturingStore(
      kyselyFor<ManufacturingDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
      scoped.executor,
      runtime,
    )
  }

  table<T extends keyof ManufacturingDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  private get engine() {
    return engineForKind(this.runtime.dialect)
  }

  /** Lock the tenant's bills of materials until the host commits. Every write takes it first. */
  async lockGraph(): Promise<void> {
    const table = this.table('mfg_bom_lock')
    // Avoid locking the gap for an absent row on MySQL before trying to insert it.
    if ((await table.select().executeTakeFirst()) === undefined) {
      await insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
        await table.insert({})
      })
    }
    await exclusiveLock(table.select(), this.engine).executeTakeFirstOrThrow()
  }

  /**
   * A bom by id. `lock` makes it a locking read, which on MySQL also sees rows
   * committed after this transaction's first read; writers hold the graph lock
   * and read this way.
   */
  async bom(bomId: string, lock = false): Promise<BomRow> {
    const query = this.table('mfg_bom').select().where('id', '=', bomId)
    const row = await (lock ? shareLock(query, this.engine) : query).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Bill of materials ${bomId} does not exist for this tenant.`,
        fix: 'Create it with manufacturing.bom.create, or correct the id.',
        details: { bomId },
      })
    }
    return row
  }

  async boms(filter: { itemId?: string; activeOnly?: boolean }): Promise<BomRow[]> {
    let query = this.table('mfg_bom').select()
    if (filter.itemId !== undefined) query = query.where('item_id', '=', filter.itemId)
    if (filter.activeOnly === true) query = query.where('active', '=', true)
    return query.orderBy('item_id', 'asc').orderBy('version', 'asc').execute()
  }

  /** The item's active version, if it has one. */
  async activeBom(itemId: string, lock = false): Promise<BomRow | undefined> {
    const query = this.table('mfg_bom')
      .select()
      .where('item_id', '=', itemId)
      .where('active', '=', true)
    return (lock ? shareLock(query, this.engine) : query).executeTakeFirst()
  }

  /** Every version of an item, locked, so the next version number and the active flag cannot move. */
  async lockedVersions(itemId: string): Promise<BomRow[]> {
    const query = this.table('mfg_bom').select().where('item_id', '=', itemId).orderBy('id', 'asc')
    return exclusiveLock(query, this.engine).execute()
  }

  async lines(bomId: string, lock = false): Promise<BomLineRow[]> {
    const query = this.table('mfg_bom_line')
      .select()
      .where('bom_id', '=', bomId)
      .orderBy('position', 'asc')
    return (lock ? shareLock(query, this.engine) : query).execute()
  }

  /** False when another transaction already created this version number. */
  async insertBom(row: BomRow): Promise<boolean> {
    return insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('mfg_bom').insert(row)
    })
  }

  async insertLines(rows: readonly BomLineRow[]): Promise<void> {
    for (const row of rows) await this.table('mfg_bom_line').insert(row)
  }

  async setActive(bomId: string, active: boolean): Promise<void> {
    await this.table('mfg_bom').update().set({ active }).where('id', '=', bomId).execute()
  }
}
