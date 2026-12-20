import {
  type Ctx,
  ErpError,
  knownErrorCodes,
  type ModuleRuntime,
  Money,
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
import { fromMicro } from './quantity'
import type {
  ListMovesFilter,
  Location,
  Move,
  MoveKind,
  Shortfall,
  ShortfallReason,
  ShortfallStatus,
  StockItem,
  Tracking,
} from './types'

/** Typed access to the inventory tables for one tenant. Not part of the public API. */

export interface LocationRow {
  tenant_id: string
  id: string
  code: string
  name: string
  active: boolean
  created_at: string
}

export interface ItemRow {
  tenant_id: string
  item_id: string
  currency: string
  quantity_micro: bigint
  value_minor: bigint
  tracking: string
  created_at: string
  updated_at: string
  /** Per whole base unit, from the last stock to come in; null before any has. */
  last_unit_cost_minor: bigint | null
}

export interface LotRow {
  tenant_id: string
  id: string
  item_id: string
  code: string
  expires_on: string | null
  received_on: string
  created_at: string
  /** A hidden cost layer of an item without lots, under FIFO. Never listed as a lot. */
  system: boolean
}

export interface LotBalanceRow {
  tenant_id: string
  item_id: string
  location_id: string
  lot_id: string
  quantity_micro: bigint
  value_minor: bigint
}

export interface BalanceRow {
  tenant_id: string
  item_id: string
  location_id: string
  quantity_micro: bigint
}

export interface MoveRow {
  tenant_id: string
  id: string
  kind: string
  location_id: string
  to_location_id: string | null
  occurred_on: string
  currency: string
  journal_id: string | null
  counter_account_id: string | null
  reference: string | null
  source_type: string | null
  source_id: string | null
  reverses_move_id: string | null
  idempotency_key: string
  request_hash: string
  created_at: string
}

export interface MoveLineRow {
  tenant_id: string
  id: string
  move_id: string
  position: bigint
  item_id: string
  location_id: string
  quantity_micro: bigint
  value_minor: bigint
  entered_unit: string | null
  entered_quantity: string | null
  lot_id: string | null
  /** Signed like `value_minor`: what the lot gained or lost, where that differs from the line's value. */
  lot_value_minor: bigint | null
}

export interface ShortfallRow {
  tenant_id: string
  id: string
  item_id: string
  location_id: string
  quantity_micro: bigint
  original_quantity_micro: bigint
  estimated_value_minor: bigint
  open_value_minor: bigint
  settled_value_minor: bigint
  unvalued: boolean
  status: string
  reason: string
  move_id: string
  source_type: string | null
  source_id: string | null
  created_at: string
  settled_at: string | null
  write_off_reason: string | null
  write_off_journal_id: string | null
}

export interface ShortfallSettlementRow {
  tenant_id: string
  id: string
  shortfall_id: string
  move_id: string
  quantity_micro: bigint
  estimate_minor: bigint
  received_value_minor: bigint
  lot_id: string | null
  created_at: string
}

export interface InventoryDatabase {
  inventory_costing_lock: { tenant_id: string; method: string | null }
  inventory_location: LocationRow
  inventory_item: ItemRow
  inventory_balance: BalanceRow
  inventory_move: MoveRow
  inventory_move_line: MoveLineRow
  inventory_lot: LotRow
  inventory_lot_balance: LotBalanceRow
  inventory_stock_shortfall: ShortfallRow
  inventory_shortfall_settlement: ShortfallSettlementRow
}

const iso = (value: string): string => toNullableIso(value) ?? value

export function rowToLocation(row: LocationRow): Location {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    active: toBoolValue(row.active),
    createdAt: iso(row.created_at),
  }
}

export function rowToStockItem(row: ItemRow): StockItem {
  const quantity = toBigIntValue(row.quantity_micro)
  const value = Money.of(toBigIntValue(row.value_minor), row.currency)
  return {
    itemId: row.item_id,
    tracking: row.tracking as Tracking,
    quantity: fromMicro(quantity),
    value,
    averageCost: quantity === 0n ? Money.zero(row.currency) : value.mulDiv(1_000_000n, quantity),
  }
}

export function rowToMove(row: MoveRow, lines: readonly MoveLineRow[]): Move {
  const sourceType = toNullableString(row.source_type)
  const sourceId = toNullableString(row.source_id)
  return {
    id: row.id,
    kind: row.kind as MoveKind,
    locationId: row.location_id,
    toLocationId: toNullableString(row.to_location_id),
    occurredOn: row.occurred_on,
    currency: row.currency,
    journalId: toNullableString(row.journal_id),
    reference: toNullableString(row.reference),
    source: sourceType === null || sourceId === null ? null : { type: sourceType, id: sourceId },
    reversesMoveId: toNullableString(row.reverses_move_id),
    lines: [...lines]
      .sort((a, b) => Number(toBigIntValue(a.position) - toBigIntValue(b.position)))
      .map((line) => ({
        itemId: line.item_id,
        locationId: line.location_id,
        quantity: fromMicro(toBigIntValue(line.quantity_micro)),
        value: Money.of(toBigIntValue(line.value_minor), row.currency),
        enteredUnit: toNullableString(line.entered_unit),
        enteredQuantity: toNullableString(line.entered_quantity),
        lotId: toNullableString(line.lot_id),
      })),
    createdAt: iso(row.created_at),
  }
}

export function rowToShortfall(
  row: ShortfallRow,
  currency: string,
  settlements: readonly ShortfallSettlementRow[] = [],
): Shortfall {
  const sourceType = toNullableString(row.source_type)
  const sourceId = toNullableString(row.source_id)
  return {
    id: row.id,
    itemId: row.item_id,
    locationId: row.location_id,
    quantity: fromMicro(toBigIntValue(row.quantity_micro)),
    originalQuantity: fromMicro(toBigIntValue(row.original_quantity_micro)),
    estimatedValue: Money.of(toBigIntValue(row.estimated_value_minor), currency),
    openValue: Money.of(toBigIntValue(row.open_value_minor), currency),
    settledValue: Money.of(toBigIntValue(row.settled_value_minor), currency),
    unvalued: toBoolValue(row.unvalued),
    status: row.status as ShortfallStatus,
    reason: row.reason as ShortfallReason,
    moveId: row.move_id,
    source: sourceType === null || sourceId === null ? null : { type: sourceType, id: sourceId },
    createdAt: iso(row.created_at),
    settledAt: toNullableIso(row.settled_at),
    writeOffReason: toNullableString(row.write_off_reason),
    settlements: settlements
      .filter((entry) => entry.shortfall_id === row.id)
      .map((entry) => ({
        moveId: entry.move_id,
        quantity: fromMicro(toBigIntValue(entry.quantity_micro)),
        estimatedValue: Money.of(toBigIntValue(entry.estimate_minor), currency),
        receivedValue: Money.of(toBigIntValue(entry.received_value_minor), currency),
        lotId: toNullableString(entry.lot_id),
        settledAt: iso(entry.created_at),
      })),
  }
}

export class InventoryStore {
  readonly db: Kysely<InventoryDatabase>
  readonly tenantId: string
  readonly executor: SqlExecutor
  readonly runtime: ModuleRuntime

  constructor(
    db: Kysely<InventoryDatabase>,
    tenantId: string,
    executor: SqlExecutor,
    runtime: ModuleRuntime,
  ) {
    this.db = db
    this.tenantId = tenantId
    this.executor = executor
    this.runtime = runtime
  }

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<InventoryStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new InventoryStore(
      kyselyFor<InventoryDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
      scoped.executor,
      runtime,
    )
  }

  table<T extends keyof InventoryDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  // ---- locations ----------------------------------------------------------

  async location(locationId: string): Promise<LocationRow> {
    const row = await this.table('inventory_location')
      .select()
      .where('id', '=', locationId)
      .executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Location ${locationId} does not exist for this tenant.`,
        fix: 'Create the location with inventory.location.create, or correct the location id.',
        details: { locationId },
      })
    }
    return row
  }

  async locations(): Promise<LocationRow[]> {
    return this.table('inventory_location').select().orderBy('code', 'asc').execute()
  }

  /** False when the code is taken. */
  async insertLocation(row: LocationRow): Promise<boolean> {
    return insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('inventory_location').insert(row)
    })
  }

  // ---- tracked items ------------------------------------------------------

  async item(itemId: string, lock = false): Promise<ItemRow | undefined> {
    const query = this.table('inventory_item').select().where('item_id', '=', itemId)
    return (
      lock ? exclusiveLock(query, engineForKind(this.runtime.dialect)) : query
    ).executeTakeFirst()
  }

  async items(itemIds?: readonly string[]): Promise<ItemRow[]> {
    let query = this.table('inventory_item').select().orderBy('item_id', 'asc')
    if (itemIds !== undefined) {
      if (itemIds.length === 0) return []
      query = query.where('item_id', 'in', [...itemIds])
    }
    return query.execute()
  }

  /** False when the item is already tracked. */
  async insertItem(row: ItemRow): Promise<boolean> {
    return insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('inventory_item').insert(row)
    })
  }

  async updateItem(
    itemId: string,
    quantity: bigint,
    value: bigint,
    lastUnitCost: bigint | null,
    now: string,
  ): Promise<void> {
    await this.table('inventory_item')
      .update()
      .set({
        quantity_micro: quantity,
        value_minor: value,
        last_unit_cost_minor: lastUnitCost,
        updated_at: now,
      })
      .where('item_id', '=', itemId)
      .execute()
  }

  async setTracking(itemId: string, tracking: string, now: string): Promise<void> {
    await this.table('inventory_item')
      .update()
      .set({ tracking, updated_at: now })
      .where('item_id', '=', itemId)
      .execute()
  }

  // ---- lots ---------------------------------------------------------------

  /**
   * An item's lot balances at these locations (every location when none are
   * given), locked in `(location_id, lot_id)` order. Callers hold the item's
   * row lock; a locking read also sees balances committed after this
   * transaction's first read on MySQL.
   */
  async lockedLotBalances(
    itemId: string,
    locationIds?: readonly string[],
  ): Promise<LotBalanceRow[]> {
    let query = this.table('inventory_lot_balance').select().where('item_id', '=', itemId)
    if (locationIds !== undefined) query = query.where('location_id', 'in', [...locationIds])
    query = query.orderBy('location_id', 'asc').orderBy('lot_id', 'asc')
    return exclusiveLock(query, engineForKind(this.runtime.dialect)).execute()
  }

  /** Lots by id, with a locking read for the same reason as `lockedLotBalances`. */
  async lotsByIds(ids: readonly string[]): Promise<LotRow[]> {
    if (ids.length === 0) return []
    const query = this.table('inventory_lot')
      .select()
      .where('id', 'in', [...ids])
      .orderBy('id', 'asc')
    return shareLock(query, engineForKind(this.runtime.dialect)).execute()
  }

  async lotByCode(itemId: string, code: string): Promise<LotRow | undefined> {
    const query = this.table('inventory_lot')
      .select()
      .where('item_id', '=', itemId)
      .where('code', '=', code)
    return shareLock(query, engineForKind(this.runtime.dialect)).executeTakeFirst()
  }

  /** False when the code is already taken for the item. */
  async insertLot(row: LotRow): Promise<boolean> {
    return insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('inventory_lot').insert(row)
    })
  }

  async setLotBalance(row: LotBalanceRow, exists: boolean): Promise<void> {
    if (exists) {
      await this.table('inventory_lot_balance')
        .update()
        .set({ quantity_micro: row.quantity_micro, value_minor: row.value_minor })
        .where('item_id', '=', row.item_id)
        .where('location_id', '=', row.location_id)
        .where('lot_id', '=', row.lot_id)
        .execute()
      return
    }
    await this.table('inventory_lot_balance').insert(row)
  }

  async lotBalances(
    filter: { itemId?: string; locationId?: string; lotId?: string } = {},
  ): Promise<LotBalanceRow[]> {
    let query = this.table('inventory_lot_balance')
      .select()
      .orderBy('item_id', 'asc')
      .orderBy('location_id', 'asc')
      .orderBy('lot_id', 'asc')
    if (filter.itemId !== undefined) query = query.where('item_id', '=', filter.itemId)
    if (filter.locationId !== undefined) query = query.where('location_id', '=', filter.locationId)
    if (filter.lotId !== undefined) query = query.where('lot_id', '=', filter.lotId)
    return query.execute()
  }

  async lots(ids?: readonly string[]): Promise<LotRow[]> {
    if (ids !== undefined && ids.length === 0) return []
    let query = this.table('inventory_lot').select().orderBy('id', 'asc')
    if (ids !== undefined) query = query.where('id', 'in', [...ids])
    return query.execute()
  }

  // ---- balances -----------------------------------------------------------

  async balances(filter: { itemId?: string; locationId?: string } = {}): Promise<BalanceRow[]> {
    let query = this.table('inventory_balance')
      .select()
      .orderBy('item_id', 'asc')
      .orderBy('location_id', 'asc')
    if (filter.itemId !== undefined) query = query.where('item_id', '=', filter.itemId)
    if (filter.locationId !== undefined) query = query.where('location_id', '=', filter.locationId)
    return query.execute()
  }

  /**
   * A location's quantity of an item, or undefined when it has never held
   * any. A locking read: callers hold the item's lock, and on MySQL only a
   * locking read sees rows committed after the transaction's first read.
   */
  async lockedBalance(itemId: string, locationId: string): Promise<bigint | undefined> {
    const query = this.table('inventory_balance')
      .select()
      .where('item_id', '=', itemId)
      .where('location_id', '=', locationId)
    const row = await exclusiveLock(query, engineForKind(this.runtime.dialect)).executeTakeFirst()
    return row === undefined ? undefined : toBigIntValue(row.quantity_micro)
  }

  /** Callers hold the item's row lock, so the read-then-write cannot race. */
  async setBalance(
    itemId: string,
    locationId: string,
    quantity: bigint,
    exists: boolean,
  ): Promise<void> {
    if (exists) {
      await this.table('inventory_balance')
        .update()
        .set({ quantity_micro: quantity })
        .where('item_id', '=', itemId)
        .where('location_id', '=', locationId)
        .execute()
      return
    }
    await this.table('inventory_balance').insert({
      tenant_id: this.tenantId,
      item_id: itemId,
      location_id: locationId,
      quantity_micro: quantity,
    })
  }

  // ---- moves --------------------------------------------------------------

  async moveByKey(key: string): Promise<MoveRow | undefined> {
    return this.table('inventory_move')
      .select()
      .where('idempotency_key', '=', key)
      .executeTakeFirst()
  }

  async move(moveId: string): Promise<MoveRow> {
    const row = await this.table('inventory_move')
      .select()
      .where('id', '=', moveId)
      .executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Stock move ${moveId} does not exist for this tenant.`,
        fix: 'List moves with inventory.move.list, or correct the move id.',
        details: { moveId },
      })
    }
    return row
  }

  /** False when a concurrent writer took the idempotency key. */
  async insertMove(row: MoveRow): Promise<boolean> {
    return insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('inventory_move').insert(row)
    })
  }

  async setMoveJournal(moveId: string, journalId: string): Promise<void> {
    await this.table('inventory_move')
      .update()
      .set({ journal_id: journalId })
      .where('id', '=', moveId)
      .execute()
  }

  async insertLines(rows: readonly MoveLineRow[]): Promise<void> {
    for (const row of rows) await this.table('inventory_move_line').insert(row)
  }

  async lines(moveIds: readonly string[]): Promise<MoveLineRow[]> {
    if (moveIds.length === 0) return []
    return this.table('inventory_move_line')
      .select()
      .where('move_id', 'in', [...moveIds])
      .execute()
  }

  /**
   * Whether any move line was entered in this unit of the item. A locking
   * read, so a move committed a moment ago is seen on every engine.
   */
  async unitUsed(itemId: string, unit: string): Promise<boolean> {
    const query = this.table('inventory_move_line')
      .select()
      .where('item_id', '=', itemId)
      .where('entered_unit', '=', unit)
      .limit(1)
    return (await shareLock(query, engineForKind(this.runtime.dialect)).execute()).length > 0
  }

  async allLines(): Promise<MoveLineRow[]> {
    return this.table('inventory_move_line').select().execute()
  }

  async movesBySource(sourceType: string, sourceId: string): Promise<MoveRow[]> {
    return this.table('inventory_move')
      .select()
      .where('source_type', '=', sourceType)
      .where('source_id', '=', sourceId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  async reversalOf(moveId: string): Promise<MoveRow | undefined> {
    return this.table('inventory_move')
      .select()
      .where('reverses_move_id', '=', moveId)
      .executeTakeFirst()
  }

  async moves(filter: ListMovesFilter & { limit: number; offset: number }): Promise<MoveRow[]> {
    let query = this.table('inventory_move')
      .select()
      .orderBy('occurred_on', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(filter.limit)
      .offset(filter.offset)
    if (filter.sourceType !== undefined) query = query.where('source_type', '=', filter.sourceType)
    if (filter.sourceId !== undefined) query = query.where('source_id', '=', filter.sourceId)
    if (filter.itemId !== undefined || filter.locationId !== undefined) {
      let ids = this.table('inventory_move_line').select()
      if (filter.itemId !== undefined) ids = ids.where('item_id', '=', filter.itemId)
      if (filter.locationId !== undefined) ids = ids.where('location_id', '=', filter.locationId)
      const moveIds = [...new Set((await ids.execute()).map((row) => row.move_id))]
      if (moveIds.length === 0) return []
      query = query.where('id', 'in', moveIds)
    }
    return query.execute()
  }

  async latestMoveDate(): Promise<string | null> {
    const row = await this.table('inventory_move')
      .select()
      .orderBy('occurred_on', 'desc')
      .limit(1)
      .executeTakeFirst()
    return row?.occurred_on ?? null
  }

  async frozenCosting(): Promise<string | null> {
    return (await this.table('inventory_costing_lock').select().executeTakeFirst())?.method ?? null
  }

  /** Lock the costing decision until the host commits, even before the first move. */
  async lockCosting(): Promise<string | null> {
    const table = this.table('inventory_costing_lock')
    const engine = engineForKind(this.runtime.dialect)
    // Avoid locking the gap for an absent row on MySQL before trying to insert it.
    if ((await table.select().executeTakeFirst()) === undefined) {
      await insertToleratingUnique(this.executor, this.runtime.dialect, () =>
        table.insert({ method: null }),
      )
    }
    return (await exclusiveLock(table.select(), engine).executeTakeFirstOrThrow()).method
  }

  async freezeCosting(method: string): Promise<void> {
    await this.table('inventory_costing_lock').update().set({ method }).execute()
  }

  /** Whether the tenant has any move. A locking read, so a move committed a moment ago is seen on every engine. */
  async hasMoves(): Promise<boolean> {
    const query = this.table('inventory_move').select().limit(1)
    return (await shareLock(query, engineForKind(this.runtime.dialect)).execute()).length > 0
  }

  // ---- shortfalls ---------------------------------------------------------

  /** The open shortfalls of an item at a location, oldest first, locked. Callers hold the item's row lock. */
  async lockedOpenShortfalls(itemId: string, locationId: string): Promise<ShortfallRow[]> {
    const query = this.table('inventory_stock_shortfall')
      .select()
      .where('item_id', '=', itemId)
      .where('location_id', '=', locationId)
      .where('status', '=', 'open')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
    return exclusiveLock(query, engineForKind(this.runtime.dialect)).execute()
  }

  /** The shortfalls a move recorded, locked, in the order they were recorded. */
  async lockedShortfallsOfMove(moveId: string): Promise<ShortfallRow[]> {
    const query = this.table('inventory_stock_shortfall')
      .select()
      .where('move_id', '=', moveId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
    return exclusiveLock(query, engineForKind(this.runtime.dialect)).execute()
  }

  async lockedShortfallsById(ids: readonly string[]): Promise<ShortfallRow[]> {
    if (ids.length === 0) return []
    const query = this.table('inventory_stock_shortfall')
      .select()
      .where('id', 'in', [...ids])
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
    return exclusiveLock(query, engineForKind(this.runtime.dialect)).execute()
  }

  async shortfall(id: string, lock = false): Promise<ShortfallRow> {
    const query = this.table('inventory_stock_shortfall').select().where('id', '=', id)
    const row = await (lock
      ? exclusiveLock(query, engineForKind(this.runtime.dialect))
      : query
    ).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Shortfall ${id} does not exist for this tenant.`,
        fix: 'List shortfalls with inventory.shortfall.list, or correct the shortfall id.',
        details: { shortfallId: id },
      })
    }
    return row
  }

  async shortfalls(
    filter: { itemId?: string; locationId?: string; status?: string; moveId?: string } = {},
  ): Promise<ShortfallRow[]> {
    let query = this.table('inventory_stock_shortfall')
      .select()
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
    if (filter.itemId !== undefined) query = query.where('item_id', '=', filter.itemId)
    if (filter.locationId !== undefined) query = query.where('location_id', '=', filter.locationId)
    if (filter.status !== undefined) query = query.where('status', '=', filter.status)
    if (filter.moveId !== undefined) query = query.where('move_id', '=', filter.moveId)
    return query.execute()
  }

  async insertShortfall(row: ShortfallRow): Promise<void> {
    await this.table('inventory_stock_shortfall').insert(row)
  }

  async updateShortfall(id: string, patch: Partial<ShortfallRow>): Promise<void> {
    await this.table('inventory_stock_shortfall').update().set(patch).where('id', '=', id).execute()
  }

  async insertSettlement(row: ShortfallSettlementRow): Promise<void> {
    await this.table('inventory_shortfall_settlement').insert(row)
  }

  /** The settlements a move made, in the order made. */
  async settlementsOfMove(moveId: string): Promise<ShortfallSettlementRow[]> {
    return this.table('inventory_shortfall_settlement')
      .select()
      .where('move_id', '=', moveId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  async settlementsOfShortfalls(ids: readonly string[]): Promise<ShortfallSettlementRow[]> {
    if (ids.length === 0) return []
    return this.table('inventory_shortfall_settlement')
      .select()
      .where('shortfall_id', 'in', [...ids])
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  async deleteSettlementsOfMove(moveId: string): Promise<void> {
    await this.table('inventory_shortfall_settlement')
      .deleteFrom()
      .where('move_id', '=', moveId)
      .execute()
  }

  async moveCount(): Promise<number> {
    return (await this.table('inventory_move').select().execute()).length
  }
}
