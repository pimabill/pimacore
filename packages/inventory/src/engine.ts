import {
  type CommandContext,
  ErpError,
  invalidInput,
  knownErrorCodes,
  Money,
  newId,
  sha256Hex,
  useDeps,
} from '@pimacore/core'
import { ledgerApi } from '@pimacore/ledger'
import { toBigIntValue, toBoolValue } from '@pimacore/storage'
import { costingOf, parseCosting } from './costing'
import { fromMicro } from './quantity'
import {
  InventoryStore,
  type ItemRow,
  type LotRow,
  type MoveLineRow,
  type MoveRow,
  rowToMove,
} from './store'
import type { Move, MoveKind, PickStrategy } from './types'

/** The code for a movement that would take more stock out of a location than it holds. */
export const INSUFFICIENT_STOCK = 'INSUFFICIENT_STOCK'

/** Changing how an item is tracked while it has stock would leave that stock without lots, or lots without stock. */
export const TRACKING_LOCKED = 'TRACKING_LOCKED'
/** An item with lots was moved without saying which lot. */
export const LOT_REQUIRED = 'LOT_REQUIRED'
/** A lot id that does not exist for the item. */
export const LOT_UNKNOWN = 'LOT_UNKNOWN'
/** An expired lot was named without `allowExpired`. */
export const LOT_EXPIRED = 'LOT_EXPIRED'
/** A `lot_expiry` item was received or counted without an expiry date. */
export const EXPIRY_REQUIRED = 'EXPIRY_REQUIRED'
/** A receipt gave an existing lot code another expiry date. */
export const LOT_EXPIRY_MISMATCH = 'LOT_EXPIRY_MISMATCH'

/** What the user typed for a line given in one of the item's units. */
export interface Entered {
  readonly unit: string
  /** Unsigned, as typed. */
  readonly quantity: string
}

/** A lot, by id, or by the code stamped on it, which is created when the item has no such lot yet. */
export type LotRef =
  | { readonly id: string }
  | { readonly code: string; readonly expiresOn: string | null }

/** Which lots an `out` or `shift` takes. */
export type LotPicking =
  | { readonly strategy: PickStrategy | null }
  | {
      readonly lots: readonly {
        readonly lotId: string
        readonly quantity: bigint
        readonly entered?: Entered
      }[]
      readonly allowExpired: boolean
    }

/**
 * What a move does to one item at one location. `in` adds stock at a known
 * value; `out` takes stock at the moving-average cost, or from the oldest
 * layers under FIFO; `set` brings a location to a counted quantity; `shift`
 * moves stock between locations without changing its value.
 */
export type Intent =
  | {
      readonly op: 'in'
      readonly itemId: string
      readonly locationId: string
      readonly quantity: bigint
      readonly value: bigint
      /** What the lot gains where that is not `value`: a reversal returns each lot what it gave up. */
      readonly lotValue?: bigint
      readonly entered?: Entered
      readonly lot?: LotRef
    }
  | {
      readonly op: 'out'
      readonly itemId: string
      readonly locationId: string
      readonly quantity: bigint
      readonly entered?: Entered
      readonly pick?: LotPicking
    }
  | {
      readonly op: 'set'
      readonly itemId: string
      readonly locationId: string
      readonly counted: bigint
      readonly unitCost: Money | null
      /** The count as typed; the line holds the variance. */
      readonly entered?: Entered
      readonly lot?: LotRef
    }
  | {
      readonly op: 'shift'
      readonly itemId: string
      readonly fromLocationId: string
      readonly toLocationId: string
      readonly quantity: bigint
      readonly entered?: Entered
      readonly pick?: LotPicking
    }

export interface MoveSpec {
  readonly kind: MoveKind
  readonly locationId: string
  readonly toLocationId: string | null
  readonly occurredOn: string
  readonly reference: string | null
  readonly source: { readonly type: string; readonly id: string } | null
  readonly reversesMoveId: string | null
  readonly idempotencyKey: string
  /** The request as the caller sent it, for replay checks. */
  readonly request: unknown
  readonly intents: readonly Intent[]
  /** Resolves the account opposite inventory; called only when the move changes value. */
  readonly counterAccount: () => Promise<string>
  /** Resolves the stock asset account; called only when the move changes value. */
  readonly inventoryAccount: () => Promise<string>
  readonly memo: string
}

interface ItemState {
  readonly row: ItemRow
  quantity: bigint
  value: bigint
}

interface BalanceState {
  quantity: bigint
  exists: boolean
}

function insufficient(
  itemId: string,
  locationId: string,
  wanted: bigint,
  available: bigint,
): ErpError {
  return new ErpError({
    code: INSUFFICIENT_STOCK,
    message: `Location ${locationId} holds ${fromMicro(available)} of item ${itemId}; ${fromMicro(wanted)} is needed.`,
    fix: 'Receive or transfer the stock first, record a count if the books are behind the shelf, or move a smaller quantity.',
    details: { itemId, locationId, wanted: fromMicro(wanted), available: fromMicro(available) },
  })
}

function notTracked(itemId: string): ErpError {
  return invalidInput(
    `Item ${itemId} is not tracked in inventory.`,
    { itemId },
    'Track the item with inventory.item.track before moving its stock.',
  )
}

/** Value of `quantity` out of an item at its moving-average cost; all of it when the item empties. */
function averageValue(state: ItemState, quantity: bigint): bigint {
  if (quantity === state.quantity) return state.value
  // Half-up on non-negative operands.
  return (state.value * quantity * 2n + state.quantity) / (state.quantity * 2n)
}

interface LotState {
  readonly itemId: string
  readonly lotId: string
  readonly locationId: string
  quantity: bigint
  value: bigint
  exists: boolean
  dirty: boolean
}

/** Part of an issue or transfer taken from one lot. */
interface LotPick {
  readonly lot: LotRow
  readonly quantity: bigint
  readonly entered: Entered | undefined
}

/** A lot is expired once its last day of use is before the date of the move. */
function expiredOn(lot: LotRow, date: string): boolean {
  return lot.expires_on !== null && lot.expires_on < date
}

/** First to expire first, undated lots last, then oldest receipt, then the order lots were created in. */
function compareLots(strategy: PickStrategy, a: LotRow, b: LotRow): number {
  if (strategy === 'fefo' && a.expires_on !== b.expires_on) {
    if (a.expires_on === null) return 1
    if (b.expires_on === null) return -1
    return a.expires_on < b.expires_on ? -1 : 1
  }
  if (a.received_on !== b.received_on) return a.received_on < b.received_on ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

/** `total` shared out in proportion to `parts`, rounded down, the last part taking the remainder. Nothing is lost. */
function allocate(total: bigint, parts: readonly bigint[]): bigint[] {
  const whole = parts.reduce((sum, part) => sum + part, 0n)
  const shares: bigint[] = []
  let assigned = 0n
  for (const [index, part] of parts.entries()) {
    const share = index === parts.length - 1 ? total - assigned : (total * part) / whole
    shares.push(share)
    assigned += share
  }
  return shares
}

/**
 * `total` shared out in proportion to `weights`, rounded down, and the units
 * lost to rounding handed out one each, in order, to the parts that still
 * have room under their `caps`. With caps that add up to at least `total`,
 * nothing is lost and no part passes its cap.
 */
function distribute(
  total: bigint,
  weights: readonly bigint[],
  caps: readonly bigint[] | undefined,
): bigint[] {
  const whole = weights.reduce((sum, weight) => sum + weight, 0n)
  const shares = weights.map((weight) => (whole === 0n ? 0n : (total * weight) / whole))
  let left = total - shares.reduce((sum, share) => sum + share, 0n)
  while (left > 0n) {
    let gave = false
    for (const [index, share] of shares.entries()) {
      if (left === 0n) break
      const cap = caps?.[index]
      if ((weights[index] ?? 0n) === 0n || (cap !== undefined && share >= cap)) continue
      shares[index] = share + 1n
      left -= 1n
      gave = true
    }
    if (!gave) break
  }
  return shares
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b)

/** What a FIFO layer gives up when `quantity` of its `total` is taken: all its value when it empties, otherwise a half-up share. The layer keeps the rest. */
function layerValue(value: bigint, quantity: bigint, total: bigint): bigint {
  if (quantity === total) return value
  return (value * quantity * 2n + total) / (total * 2n)
}

/** The code a hidden FIFO layer carries: lots need one, and no lot a user names can look like it. */
const SYSTEM_LOT_CODE = 'system:'

/** `quantity / total` of `value`, half away from zero; all of it when the whole quantity goes. */
function proRata(value: bigint, quantity: bigint, total: bigint): bigint {
  if (quantity === total) return value
  const magnitude = value < 0n ? -value : value
  const share = (magnitude * quantity * 2n + total) / (total * 2n)
  return value < 0n ? -share : share
}

function intentLocations(intent: Intent): string[] {
  return intent.op === 'shift' ? [intent.fromLocationId, intent.toLocationId] : [intent.locationId]
}

function intentLotIds(intent: Intent): string[] {
  if ((intent.op === 'in' || intent.op === 'set') && intent.lot !== undefined) {
    return 'id' in intent.lot ? [intent.lot.id] : []
  }
  if ((intent.op === 'out' || intent.op === 'shift') && intent.pick !== undefined) {
    return 'lots' in intent.pick ? intent.pick.lots.map((entry) => entry.lotId) : []
  }
  return []
}

/**
 * An item without lots has none to name. Under FIFO its hidden cost layers
 * can be named by id, which is how a reversal returns to the layer it left.
 */
function assertNoLots(intent: Intent, fifo: boolean): void {
  const named =
    intent.op === 'in' || intent.op === 'set'
      ? intent.lot !== undefined && !(fifo && 'id' in intent.lot)
      : intent.pick !== undefined && !(fifo && 'lots' in intent.pick)
  if (named) {
    throw invalidInput(
      `Item ${intent.itemId} is not tracked by lot, so a move cannot name a lot.`,
      { itemId: intent.itemId },
      'Set the item to lot or lot_expiry tracking with inventory.item.set_tracking while it has no stock, or leave the lot out.',
    )
  }
}

/** A receipt or count of an item with lots says which lot, and for `lot_expiry` when it expires. */
function assertLotsGiven(tracking: string, intent: Intent): void {
  if (intent.op !== 'in' && intent.op !== 'set') return
  if (intent.lot === undefined) {
    throw new ErpError({
      code: LOT_REQUIRED,
      message: `Item ${intent.itemId} is tracked by lot, so ${intent.op === 'in' ? 'stock put into it' : 'a count of it'} needs a lot.`,
      fix: 'Give the lot code on the line (and expiresOn for an item tracked with expiry).',
      details: { itemId: intent.itemId },
    })
  }
  if ('id' in intent.lot) return
  if (tracking === 'lot_expiry' && intent.lot.expiresOn === null) {
    throw new ErpError({
      code: EXPIRY_REQUIRED,
      message: `Item ${intent.itemId} is tracked with expiry, so lot ${intent.lot.code} needs an expiry date.`,
      fix: 'Give expiresOn, the lot’s last day of use, on the line.',
      details: { itemId: intent.itemId, code: intent.lot.code },
    })
  }
  if (tracking === 'lot' && intent.lot.expiresOn !== null) {
    throw invalidInput(
      `Item ${intent.itemId} is tracked by lot without expiry, so lot ${intent.lot.code} cannot have an expiry date.`,
      { itemId: intent.itemId },
      'Leave expiresOn out, or set the item to lot_expiry tracking with inventory.item.set_tracking while it has no stock.',
    )
  }
}

function lotUnknown(itemId: string, lotId: string): ErpError {
  return new ErpError({
    code: LOT_UNKNOWN,
    message: `Lot ${lotId} is not a lot of item ${itemId}.`,
    fix: 'List the item’s lots with inventory.stock.by_lot and use one of those ids.',
    details: { itemId, lotId },
  })
}

function lotExpired(lot: LotRow, date: string): ErpError {
  return new ErpError({
    code: LOT_EXPIRED,
    message: `Lot ${lot.code} of item ${lot.item_id} expired on ${lot.expires_on ?? ''}, before ${date}.`,
    fix: 'Take stock from a lot that is in date, or pass allowExpired: true to take this lot knowingly; the move is audited.',
    details: { itemId: lot.item_id, lotId: lot.id, expiresOn: lot.expires_on },
  })
}

function insufficientLot(
  itemId: string,
  locationId: string,
  lot: LotRow,
  wanted: bigint,
  available: bigint,
): ErpError {
  return new ErpError({
    code: INSUFFICIENT_STOCK,
    message: `Lot ${lot.code} of item ${itemId} holds ${fromMicro(available)} at location ${locationId}; ${fromMicro(wanted)} is needed.`,
    fix: 'Take a smaller quantity from this lot, name other lots too, or let the stock be picked.',
    details: {
      itemId,
      locationId,
      lotId: lot.id,
      wanted: fromMicro(wanted),
      available: fromMicro(available),
    },
  })
}

function insufficientInDate(
  itemId: string,
  locationId: string,
  wanted: bigint,
  inDate: bigint,
  expired: bigint,
): ErpError {
  return new ErpError({
    code: INSUFFICIENT_STOCK,
    message: `Location ${locationId} holds ${fromMicro(inDate)} of item ${itemId} that is in date${expired > 0n ? ` and ${fromMicro(expired)} that has expired` : ''}; ${fromMicro(wanted)} is needed. Expired lots are never picked automatically.`,
    fix: 'Receive or transfer stock first, move a smaller quantity, or name an expired lot with allowExpired: true to take it knowingly.',
    details: {
      itemId,
      locationId,
      wanted: fromMicro(wanted),
      available: fromMicro(inDate),
      expired: fromMicro(expired),
    },
  })
}

/**
 * Apply a move: claim its idempotency key, lock the items it touches, value
 * each line, update balances, and post one journal for the net change in
 * value. Lock order: period, then items by id, then accounts (in the ledger).
 */
export async function applyMove(cx: CommandContext, spec: MoveSpec): Promise<Move> {
  const { ledger } = useDeps(cx.runtime, { ledger: ledgerApi })
  const store = await InventoryStore.open(cx.runtime, cx.ctx)
  const hash = sha256Hex(JSON.stringify(spec.request))

  const prior = await store.moveByKey(spec.idempotencyKey)
  if (prior !== undefined) {
    if (prior.request_hash !== hash) {
      throw new ErpError({
        code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
        message: `Idempotency key ${spec.idempotencyKey} was already used with a different stock move.`,
        fix: 'Reuse the original request with this key, or choose a new key for a new move.',
        details: { key: spec.idempotencyKey },
      })
    }
    cx.unchanged('idempotent replay')
    return rowToMove(prior, await store.lines([prior.id]))
  }

  await ledger.lockPeriod(cx.ctx, spec.occurredOn)
  let method = await store.frozenCosting()
  if (method === null) {
    method = await store.lockCosting()
    if (method === null) {
      method = await costingOf(cx.runtime, cx.ctx, true)
      await store.freezeCosting(method)
    }
  }
  const fifo = parseCosting(method) === 'fifo'
  const locationIds = new Set<string>([spec.locationId])
  if (spec.toLocationId !== null) locationIds.add(spec.toLocationId)
  for (const intent of spec.intents) {
    if (intent.op === 'shift') {
      locationIds.add(intent.fromLocationId)
      locationIds.add(intent.toLocationId)
    } else {
      locationIds.add(intent.locationId)
    }
  }
  for (const locationId of [...locationIds].sort()) {
    const location = await store.location(locationId)
    if (!location.active) {
      throw invalidInput(`Location ${location.code} is inactive.`, { locationId })
    }
  }

  // Lock every item the move touches, in id order.
  const items = new Map<string, ItemState>()
  for (const itemId of [...new Set(spec.intents.map((intent) => intent.itemId))].sort()) {
    const row = await store.item(itemId, true)
    if (row === undefined) throw notTracked(itemId)
    items.set(itemId, {
      row,
      quantity: toBigIntValue(row.quantity_micro),
      value: toBigIntValue(row.value_minor),
    })
  }
  const currencies = new Set([...items.values()].map((state) => state.row.currency))
  if (currencies.size > 1) {
    throw invalidInput(
      `A stock move values every line in one currency; these items are kept in ${[...currencies].join(' and ')}.`,
      undefined,
      'Move items kept in different currencies separately.',
    )
  }
  const currency = [...currencies][0] ?? 'XXX'

  const balances = new Map<string, BalanceState>()
  const balanceOf = async (itemId: string, locationId: string): Promise<BalanceState> => {
    const key = `${itemId}\u0000${locationId}`
    let state = balances.get(key)
    if (state === undefined) {
      const quantity = await store.lockedBalance(itemId, locationId)
      state = { quantity: quantity ?? 0n, exists: quantity !== undefined }
      balances.set(key, state)
    }
    return state
  }

  // Lots: every balance of a tracked item at the locations the move touches is read under lock,
  // after the item's own lock and in (location_id, lot_id) order, before any is changed.
  const lotsById = new Map<string, LotRow>()
  const lotsByCode = new Map<string, LotRow>()
  const newLots: LotRow[] = []
  const lotStates = new Map<string, LotState>()
  const expiredTaken = new Set<string>()
  const registerLot = (lot: LotRow) => {
    lotsById.set(lot.id, lot)
    lotsByCode.set(`${lot.item_id}\u0000${lot.code}`, lot)
  }
  const lotOf = (itemId: string, lotId: string): LotRow => {
    const lot = lotsById.get(lotId)
    if (lot === undefined || lot.item_id !== itemId) throw lotUnknown(itemId, lotId)
    return lot
  }
  const lotStateOf = (lot: LotRow, locationId: string): LotState => {
    const key = `${lot.id}\u0000${locationId}`
    let state = lotStates.get(key)
    if (state === undefined) {
      state = {
        itemId: lot.item_id,
        lotId: lot.id,
        locationId,
        quantity: 0n,
        value: 0n,
        exists: false,
        dirty: false,
      }
      lotStates.set(key, state)
    }
    return state
  }

  // Under FIFO every item keeps cost layers, so its lots are loaded even when it is not tracked by lot.
  const layered = (state: ItemState) => fifo || state.row.tracking !== 'none'
  for (const [itemId, state] of items) {
    const own = spec.intents.filter((intent) => intent.itemId === itemId)
    if (state.row.tracking === 'none') {
      for (const intent of own) assertNoLots(intent, fifo)
      if (!fifo) continue
    }
    const locations = new Set<string>()
    const ids = new Set<string>()
    for (const intent of own) {
      if (state.row.tracking !== 'none') assertLotsGiven(state.row.tracking, intent)
      for (const locationId of intentLocations(intent)) locations.add(locationId)
      for (const lotId of intentLotIds(intent)) ids.add(lotId)
    }
    // Moving average settles lot values across the whole item, so it reads every location.
    const lotRows = await store.lockedLotBalances(itemId, fifo ? [...locations].sort() : undefined)
    for (const row of lotRows) {
      lotStates.set(`${row.lot_id}\u0000${row.location_id}`, {
        itemId,
        lotId: row.lot_id,
        locationId: row.location_id,
        quantity: toBigIntValue(row.quantity_micro),
        value: toBigIntValue(row.value_minor),
        exists: true,
        dirty: false,
      })
      ids.add(row.lot_id)
    }
    for (const lot of await store.lotsByIds([...ids])) registerLot(lot)
    for (const intent of own) {
      for (const lotId of intentLotIds(intent)) {
        const lot = lotOf(itemId, lotId)
        if (state.row.tracking === 'none' && !toBoolValue(lot.system)) assertNoLots(intent, false)
      }
    }
  }

  /** The item's lot for a reference, or undefined when the code is new. */
  const findLot = async (itemId: string, ref: LotRef): Promise<LotRow | undefined> => {
    if ('id' in ref) return lotOf(itemId, ref.id)
    const key = `${itemId}\u0000${ref.code}`
    let lot = lotsByCode.get(key)
    if (lot === undefined) {
      lot = await store.lotByCode(itemId, ref.code)
      if (lot !== undefined) registerLot(lot)
    }
    if (lot !== undefined && ref.expiresOn !== null && lot.expires_on !== ref.expiresOn) {
      throw new ErpError({
        code: LOT_EXPIRY_MISMATCH,
        message: `Lot ${ref.code} of item ${itemId} expires on ${lot.expires_on ?? 'no date'}, not ${ref.expiresOn}.`,
        fix: 'Use the expiry date the lot was first received with, or receive this stock under a new lot code.',
        details: { itemId, code: ref.code, expiresOn: lot.expires_on, given: ref.expiresOn },
      })
    }
    return lot
  }
  const createLot = (itemId: string, ref: LotRef | null): LotRow => {
    if (ref !== null && 'id' in ref) throw lotUnknown(itemId, ref.id)
    const id = newId(cx.runtime.clock.now().getTime())
    // A null ref is the hidden cost layer of a receipt of an item without lots, under FIFO.
    const lot: LotRow = {
      tenant_id: store.tenantId,
      id,
      item_id: itemId,
      code: ref === null ? `${SYSTEM_LOT_CODE}${id}` : ref.code,
      expires_on: ref === null ? null : ref.expiresOn,
      received_on: spec.occurredOn,
      created_at: cx.runtime.clock.now().toISOString(),
      system: ref === null,
    }
    newLots.push(lot)
    registerLot(lot)
    return lot
  }

  const moveId = newId(cx.runtime.clock.now().getTime())
  const lines: Omit<MoveLineRow, 'id' | 'position'>[] = []
  // The typed quantity keeps the sign of the line, except for a count, which records what was counted.
  const typed = (entered: Entered | undefined, negative: boolean) =>
    entered === undefined
      ? { entered_unit: null, entered_quantity: null }
      : {
          entered_unit: entered.unit,
          entered_quantity: negative ? `-${entered.quantity}` : entered.quantity,
        }
  const line = (
    itemId: string,
    locationId: string,
    quantity: bigint,
    value: bigint,
    entered: Pick<MoveLineRow, 'entered_unit' | 'entered_quantity'> = typed(undefined, false),
    lotId: string | null = null,
    lotValue: bigint | null = null,
  ) => {
    lines.push({
      ...entered,
      lot_value_minor: lotValue,
      tenant_id: store.tenantId,
      move_id: moveId,
      item_id: itemId,
      location_id: locationId,
      quantity_micro: quantity,
      value_minor: value,
      lot_id: lotId,
    })
  }
  /**
   * Value a lot was given beyond what the item received, per item, with the
   * lots it went to; the item's other lots make it up once the move is done.
   */
  const unsettled = new Map<string, { gap: bigint; lots: Set<LotState> }>()
  const take = async (
    state: ItemState,
    itemId: string,
    locationId: string,
    quantity: bigint,
    entered: Pick<MoveLineRow, 'entered_unit' | 'entered_quantity'>,
  ) => {
    const balance = await balanceOf(itemId, locationId)
    if (quantity > balance.quantity)
      throw insufficient(itemId, locationId, quantity, balance.quantity)
    const value = averageValue(state, quantity)
    balance.quantity -= quantity
    state.quantity -= quantity
    state.value -= value
    line(itemId, locationId, -quantity, -value, entered)
  }
  const put = async (
    state: ItemState,
    itemId: string,
    locationId: string,
    quantity: bigint,
    value: bigint,
    entered: Pick<MoveLineRow, 'entered_unit' | 'entered_quantity'>,
    lot?: LotRow,
    lotValue?: bigint,
  ) => {
    const balance = await balanceOf(itemId, locationId)
    balance.quantity += quantity
    state.quantity += quantity
    state.value += value
    if (lot !== undefined) {
      const lotState = lotStateOf(lot, locationId)
      lotState.quantity += quantity
      lotState.value += lotValue ?? value
      lotState.dirty = true
      if (lotValue !== undefined && lotValue !== value) {
        const owed = unsettled.get(itemId) ?? { gap: 0n, lots: new Set<LotState>() }
        owed.gap += lotValue - value
        owed.lots.add(lotState)
        unsettled.set(itemId, owed)
      }
    }
    line(itemId, locationId, quantity, value, entered, lot?.id ?? null)
  }
  /** Which lots, and how much of each, an issue or transfer of `quantity` takes from a location. */
  const pickLots = (
    state: ItemState,
    itemId: string,
    locationId: string,
    quantity: bigint,
    pick: LotPicking | undefined,
    entered: Entered | undefined,
  ): LotPick[] => {
    if (pick !== undefined && 'lots' in pick) {
      return pick.lots.map((entry) => {
        const lot = lotOf(itemId, entry.lotId)
        if (expiredOn(lot, spec.occurredOn)) {
          if (!pick.allowExpired) throw lotExpired(lot, spec.occurredOn)
          expiredTaken.add(lot.id)
        }
        return { lot, quantity: entry.quantity, entered: entry.entered }
      })
    }
    const strategy: PickStrategy =
      pick?.strategy ?? (state.row.tracking === 'lot_expiry' ? 'fefo' : 'fifo')
    const here = [...lotStates.values()].filter(
      (lotState) =>
        lotState.itemId === itemId && lotState.locationId === locationId && lotState.quantity > 0n,
    )
    const fresh = here
      .filter((lotState) => !expiredOn(lotOf(itemId, lotState.lotId), spec.occurredOn))
      .sort((a, b) => compareLots(strategy, lotOf(itemId, a.lotId), lotOf(itemId, b.lotId)))
    const available = fresh.reduce((sum, lotState) => sum + lotState.quantity, 0n)
    if (available < quantity) {
      const held = here.reduce((sum, lotState) => sum + lotState.quantity, 0n)
      if (state.row.tracking === 'none') throw insufficient(itemId, locationId, quantity, held)
      throw insufficientInDate(itemId, locationId, quantity, available, held - available)
    }
    const picks: LotPick[] = []
    let remaining = quantity
    for (const lotState of fresh) {
      if (remaining === 0n) break
      let taken = remaining
      if (lotState.quantity < remaining) taken = lotState.quantity
      picks.push({
        lot: lotOf(itemId, lotState.lotId),
        quantity: taken,
        entered: picks.length === 0 ? entered : undefined,
      })
      remaining -= taken
    }
    return picks
  }
  /**
   * Take from specific lots at a location. Under FIFO each lot gives up its
   * own value in proportion to the quantity taken. Under moving average the
   * item's value leaves at its average cost, shared out by quantity, then
   * corrected so that no lot gives up more than it holds and a lot that
   * empties gives up all it holds (see `moveAverageValue`).
   */
  const takeFromLots = async (
    state: ItemState,
    itemId: string,
    locationId: string,
    picks: readonly LotPick[],
    negativeEntered: boolean,
  ) => {
    const total = picks.reduce((sum, entry) => sum + entry.quantity, 0n)
    const balance = await balanceOf(itemId, locationId)
    if (total > balance.quantity) throw insufficient(itemId, locationId, total, balance.quantity)
    for (const entry of picks) {
      const held = lotStateOf(entry.lot, locationId).quantity
      if (entry.quantity > held) {
        throw insufficientLot(itemId, locationId, entry.lot, entry.quantity, held)
      }
    }
    const average = fifo ? 0n : averageValue(state, total)
    balance.quantity -= total
    state.quantity -= total
    const lotStatesOf = picks.map((entry) => lotStateOf(entry.lot, locationId))
    const takes = fifo
      ? picks.map((entry, index) =>
          layerValue(
            lotStatesOf[index]?.value ?? 0n,
            entry.quantity,
            lotStatesOf[index]?.quantity ?? 0n,
          ),
        )
      : averageTakes(average, picks, lotStatesOf)
    const taken = takes.reduce((sum, take) => sum + take, 0n)
    // Under moving average the lines carry the item's average, shared out by quantity, which is what
    // the journal posts; the lots give up what they actually hold, kept in `lot_value_minor`.
    const lineShares = fifo
      ? takes
      : allocate(
          average,
          picks.map((entry) => entry.quantity),
        )
    state.value -= fifo ? taken : average
    for (const [index, entry] of picks.entries()) {
      const take = takes[index] ?? 0n
      const lotState = lotStatesOf[index]
      if (lotState === undefined) continue
      lotState.quantity -= entry.quantity
      lotState.value -= take
      lotState.dirty = true
      const share = lineShares[index] ?? 0n
      line(
        itemId,
        locationId,
        -entry.quantity,
        -share,
        typed(entry.entered, negativeEntered),
        entry.lot.id,
        share === take ? null : -take,
      )
    }
    if (!fifo) moveAverageValue(itemId, average - taken)
  }
  /**
   * What each picked lot gives up when `average` of the item's value leaves
   * with them. Each gets its share by quantity, but never more than it
   * holds, and a lot that empties gives up everything it holds. The gap
   * this opens against `average` falls first on the other picked lots that
   * stay in stock, within what they hold. Anything left over is for
   * `moveAverageValue`.
   */
  const averageTakes = (
    average: bigint,
    picks: readonly LotPick[],
    held: readonly LotState[],
  ): bigint[] => {
    const takes = allocate(
      average,
      picks.map((entry) => entry.quantity),
    )
    const stays = picks.map((entry, index) => entry.quantity < (held[index]?.quantity ?? 0n))
    for (const [index, lotState] of held.entries()) {
      takes[index] =
        stays[index] === true ? min(takes[index] ?? 0n, lotState.value) : lotState.value
    }
    let gap = average - takes.reduce((sum, take) => sum + take, 0n)
    if (gap > 0n) {
      const rooms = held.map((lotState, index) =>
        stays[index] === true ? lotState.value - (takes[index] ?? 0n) : 0n,
      )
      const room = rooms.reduce((sum, amount) => sum + amount, 0n)
      const more = distribute(min(gap, room), rooms, rooms)
      for (const [index, amount] of more.entries()) takes[index] = (takes[index] ?? 0n) + amount
      gap -= more.reduce((sum, amount) => sum + amount, 0n)
    } else if (gap < 0n) {
      const shares = held.map((_, index) => (stays[index] === true ? (takes[index] ?? 0n) : 0n))
      const share = shares.reduce((sum, amount) => sum + amount, 0n)
      const less = distribute(min(-gap, share), shares, shares)
      for (const [index, amount] of less.entries()) takes[index] = (takes[index] ?? 0n) - amount
    }
    return takes
  }
  /**
   * Moves `gap` of value between the item's lots after a take: a positive gap
   * comes off lots that hold value, by value; a negative one goes to lots in
   * stock, by quantity. The lots still add up to the item's value, and no
   * lot goes below nothing.
   */
  const moveAverageValue = (itemId: string, gap: bigint, apart?: ReadonlySet<LotState>) => {
    if (gap === 0n) return
    const states = [...lotStates.values()]
      .filter((lotState) => lotState.itemId === itemId)
      .sort(
        (a, b) =>
          (a.locationId === b.locationId ? 0 : a.locationId < b.locationId ? -1 : 1) ||
          (a.lotId === b.lotId ? 0 : a.lotId < b.lotId ? -1 : 1),
      )
    const shrinks = gap > 0n
    const holds = (lotState: LotState) => (shrinks ? lotState.value > 0n : lotState.quantity > 0n)
    // Lots named in `apart` were just put right, so the rest make up the difference, if they can.
    const spare = states.filter((lotState) => holds(lotState) && apart?.has(lotState) !== true)
    const room = spare.reduce((sum, lotState) => sum + (shrinks ? lotState.value : 1n), 0n)
    const others = spare.length > 0 && (!shrinks || room >= gap) ? spare : states.filter(holds)
    const amounts = shrinks
      ? distribute(
          gap,
          others.map((lotState) => lotState.value),
          others.map((lotState) => lotState.value),
        )
      : distribute(
          -gap,
          others.map((lotState) => lotState.quantity),
          undefined,
        )
    if (amounts.reduce((sum, amount) => sum + amount, 0n) !== (shrinks ? gap : -gap)) {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Item ${itemId} has ${gap} of lot value that its other lots cannot take.`,
        fix: 'Report this: the lots of an item no longer add up to its value.',
        details: { itemId },
      })
    }
    for (const [index, lotState] of others.entries()) {
      const amount = amounts[index] ?? 0n
      if (amount === 0n) continue
      lotState.value += shrinks ? -amount : amount
      lotState.dirty = true
    }
  }
  /** The value of stock found at a count: the item's average cost, or the line's cost when it has none. */
  const foundValue = (
    state: ItemState,
    intent: Extract<Intent, { op: 'set' }>,
    variance: bigint,
  ): bigint => {
    if (state.quantity > 0n) {
      return (state.value * variance * 2n + state.quantity) / (state.quantity * 2n)
    }
    if (intent.unitCost === null) {
      throw invalidInput(
        `The count finds ${fromMicro(variance)} of item ${intent.itemId}, which has no stock and so no average cost.`,
        { itemId: intent.itemId },
        'Give a unitCost on the count line for stock found where the books show none.',
      )
    }
    if (intent.unitCost.currency !== state.row.currency) {
      throw invalidInput(
        `Item ${intent.itemId} is kept in ${state.row.currency}; the unit cost is in ${intent.unitCost.currency}.`,
      )
    }
    return intent.unitCost.timesDecimal(fromMicro(variance), 'half-up').amount
  }

  for (const intent of spec.intents) {
    const state = items.get(intent.itemId)
    if (state === undefined) throw notTracked(intent.itemId)
    const withLots = layered(state)
    const tracked = state.row.tracking !== 'none'
    switch (intent.op) {
      case 'in': {
        const lot =
          intent.lot === undefined
            ? tracked || !fifo
              ? undefined
              : createLot(intent.itemId, null)
            : ((await findLot(intent.itemId, intent.lot)) ?? createLot(intent.itemId, intent.lot))
        await put(
          state,
          intent.itemId,
          intent.locationId,
          intent.quantity,
          intent.value,
          typed(intent.entered, false),
          lot,
          intent.lotValue,
        )
        break
      }
      case 'out':
        if (withLots) {
          await takeFromLots(
            state,
            intent.itemId,
            intent.locationId,
            pickLots(
              state,
              intent.itemId,
              intent.locationId,
              intent.quantity,
              intent.pick,
              intent.entered,
            ),
            true,
          )
          break
        }
        await take(
          state,
          intent.itemId,
          intent.locationId,
          intent.quantity,
          typed(intent.entered, true),
        )
        break
      case 'shift': {
        const from = await balanceOf(intent.itemId, intent.fromLocationId)
        if (intent.quantity > from.quantity) {
          throw insufficient(intent.itemId, intent.fromLocationId, intent.quantity, from.quantity)
        }
        const to = await balanceOf(intent.itemId, intent.toLocationId)
        from.quantity -= intent.quantity
        to.quantity += intent.quantity
        if (!withLots) {
          line(
            intent.itemId,
            intent.fromLocationId,
            -intent.quantity,
            0n,
            typed(intent.entered, true),
          )
          line(
            intent.itemId,
            intent.toLocationId,
            intent.quantity,
            0n,
            typed(intent.entered, false),
          )
          break
        }
        for (const entry of pickLots(
          state,
          intent.itemId,
          intent.fromLocationId,
          intent.quantity,
          intent.pick,
          intent.entered,
        )) {
          const source = lotStateOf(entry.lot, intent.fromLocationId)
          if (entry.quantity > source.quantity) {
            throw insufficientLot(
              intent.itemId,
              intent.fromLocationId,
              entry.lot,
              entry.quantity,
              source.quantity,
            )
          }
          // The lot's value travels with it, in proportion to the quantity moved.
          const carried = proRata(source.value, entry.quantity, source.quantity)
          const target = lotStateOf(entry.lot, intent.toLocationId)
          source.quantity -= entry.quantity
          source.value -= carried
          source.dirty = true
          target.quantity += entry.quantity
          target.value += carried
          target.dirty = true
          line(
            intent.itemId,
            intent.fromLocationId,
            -entry.quantity,
            0n,
            typed(entry.entered, true),
            entry.lot.id,
          )
          line(
            intent.itemId,
            intent.toLocationId,
            entry.quantity,
            0n,
            typed(entry.entered, false),
            entry.lot.id,
          )
        }
        break
      }
      case 'set': {
        const balance = await balanceOf(intent.itemId, intent.locationId)
        const lot =
          tracked && intent.lot !== undefined ? await findLot(intent.itemId, intent.lot) : undefined
        const current = tracked
          ? lot === undefined
            ? 0n
            : lotStateOf(lot, intent.locationId).quantity
          : balance.quantity
        const variance = intent.counted - current
        if (variance < 0n) {
          if (lot === undefined && fifo) {
            // Stock missing from an item without lots comes off its oldest layers.
            await takeFromLots(
              state,
              intent.itemId,
              intent.locationId,
              pickLots(
                state,
                intent.itemId,
                intent.locationId,
                -variance,
                undefined,
                intent.entered,
              ),
              false,
            )
          } else if (lot === undefined) {
            await take(
              state,
              intent.itemId,
              intent.locationId,
              -variance,
              typed(intent.entered, false),
            )
          } else {
            await takeFromLots(
              state,
              intent.itemId,
              intent.locationId,
              [{ lot, quantity: -variance, entered: intent.entered }],
              false,
            )
          }
        } else if (variance > 0n) {
          const found =
            lot ??
            (intent.lot === undefined
              ? fifo
                ? createLot(intent.itemId, null)
                : undefined
              : createLot(intent.itemId, intent.lot))
          await put(
            state,
            intent.itemId,
            intent.locationId,
            variance,
            foundValue(state, intent, variance),
            typed(intent.entered, false),
            found,
          )
        }
        break
      }
    }
  }

  for (const [itemId, owed] of unsettled) moveAverageValue(itemId, owed.gap, owed.lots)

  const now = cx.runtime.clock.now().toISOString()
  const net = lines.reduce((sum, entry) => sum + entry.value_minor, 0n)
  const counterAccountId = net === 0n ? null : await spec.counterAccount()
  const inventoryAccountId = net === 0n ? null : await spec.inventoryAccount()
  const row: MoveRow = {
    tenant_id: store.tenantId,
    id: moveId,
    kind: spec.kind,
    location_id: spec.locationId,
    to_location_id: spec.toLocationId,
    occurred_on: spec.occurredOn,
    currency,
    journal_id: null,
    counter_account_id: counterAccountId,
    reference: spec.reference,
    source_type: spec.source?.type ?? null,
    source_id: spec.source?.id ?? null,
    reverses_move_id: spec.reversesMoveId,
    idempotency_key: spec.idempotencyKey,
    request_hash: hash,
    created_at: now,
  }
  // Claim the key before posting, so a concurrent twin fails here and retries into a replay.
  if (!(await store.insertMove(row))) {
    throw new ErpError({
      code: knownErrorCodes.RETRYABLE_CONFLICT,
      message: `A concurrent stock move used idempotency key ${spec.idempotencyKey}.`,
      fix: 'Retry the whole transaction; the retry replays the original move.',
      retryable: true,
      details: { key: spec.idempotencyKey },
    })
  }
  const lineRows: MoveLineRow[] = lines.map((entry, index) => ({
    ...entry,
    id: newId(cx.runtime.clock.now().getTime()),
    position: BigInt(index),
  }))
  await store.insertLines(lineRows)
  for (const lot of newLots) {
    if (!(await store.insertLot(lot))) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `A concurrent stock move created lot ${lot.code} of item ${lot.item_id}.`,
        fix: 'Retry the whole transaction; the retry finds the lot and adds to it.',
        retryable: true,
        details: { itemId: lot.item_id, code: lot.code },
      })
    }
  }
  for (const [key, balance] of balances) {
    const [itemId = '', locationId = ''] = key.split('\u0000')
    await store.setBalance(itemId, locationId, balance.quantity, balance.exists)
  }
  const touched = [...lotStates.values()]
    .filter((lotState) => lotState.dirty)
    .sort(
      (a, b) =>
        (a.itemId === b.itemId ? 0 : a.itemId < b.itemId ? -1 : 1) ||
        (a.locationId === b.locationId ? 0 : a.locationId < b.locationId ? -1 : 1) ||
        (a.lotId === b.lotId ? 0 : a.lotId < b.lotId ? -1 : 1),
    )
  for (const lotState of touched) {
    if (lotState.value < 0n || (lotState.quantity === 0n && lotState.value !== 0n)) {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Lot ${lotState.lotId} of item ${lotState.itemId} would hold ${lotState.value} for ${fromMicro(lotState.quantity)}.`,
        fix: 'Report this: a stock move left a lot with a negative value, or with value and no stock.',
        details: {
          itemId: lotState.itemId,
          lotId: lotState.lotId,
          locationId: lotState.locationId,
        },
      })
    }
    await store.setLotBalance(
      {
        tenant_id: store.tenantId,
        item_id: lotState.itemId,
        location_id: lotState.locationId,
        lot_id: lotState.lotId,
        quantity_micro: lotState.quantity,
        value_minor: lotState.value,
      },
      lotState.exists,
    )
  }
  for (const [itemId, state] of items) {
    if (state.quantity === 0n && state.value !== 0n) {
      // Only an `in` with value into an empty item and out again could leave this; never expected.
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Item ${itemId} would hold value with no stock.`,
        fix: 'Report this: a stock move left value behind on an empty item.',
      })
    }
    await store.updateItem(itemId, state.quantity, state.value, now)
  }

  let journalId: string | null = null
  if (net !== 0n && counterAccountId !== null && inventoryAccountId !== null) {
    const amount = Money.of(net, currency)
    const posted = await ledger.post(cx.ctx, {
      occurredOn: spec.occurredOn,
      currency,
      lines: [
        { accountId: inventoryAccountId, amount },
        { accountId: counterAccountId, amount: amount.negate() },
      ],
      series: 'STK',
      source: { type: 'inventory_move', id: moveId },
      idempotencyKey: `inventory-move:${moveId}`,
      memo: spec.memo,
    })
    journalId = posted.journal.id
    await store.setMoveJournal(moveId, journalId)
  }

  cx.audit({
    action: `inventory.${spec.kind}`,
    entityType: 'inventory_move',
    entityId: moveId,
    changes: {
      kind: { from: null, to: spec.kind },
      location_id: { from: null, to: spec.locationId },
      occurred_on: { from: null, to: spec.occurredOn },
      lines: { from: null, to: lineRows.length },
      ...(expiredTaken.size === 0
        ? {}
        : { expired_lots_taken: { from: null, to: [...expiredTaken].sort().join(',') } }),
      value_minor: { from: null, to: net.toString() },
      journal_id: { from: null, to: journalId },
      ...(spec.source === null
        ? {}
        : { source: { from: null, to: `${spec.source.type}:${spec.source.id}` } }),
      ...(spec.reversesMoveId === null
        ? {}
        : { reverses_move_id: { from: null, to: spec.reversesMoveId } }),
    },
  })
  cx.emit({
    type: 'inventory.moved',
    payload: {
      moveId,
      kind: spec.kind,
      locationId: spec.locationId,
      occurredOn: spec.occurredOn,
      currency,
      value: net.toString(),
      journalId,
      items: [...items.keys()],
    },
    aggregateType: 'inventory_move',
    aggregateId: moveId,
  })
  return rowToMove({ ...row, journal_id: journalId }, lineRows)
}

/**
 * The intents that undo a move. Stock that came in leaves at today's
 * average cost; stock that went out comes back at the value it left with;
 * a transfer moves back.
 */
export function reversalIntents(move: MoveRow, lines: readonly MoveLineRow[]): Intent[] {
  const ordered = [...lines].sort((a, b) =>
    Number(toBigIntValue(a.position) - toBigIntValue(b.position)),
  )
  if (move.kind === 'transfer') {
    const intents: Intent[] = []
    for (const entry of ordered) {
      const quantity = toBigIntValue(entry.quantity_micro)
      if (quantity > 0n && move.to_location_id !== null) {
        intents.push({
          op: 'shift',
          itemId: entry.item_id,
          fromLocationId: entry.location_id,
          toLocationId: move.location_id,
          quantity,
          ...(entry.lot_id === null ? {} : { pick: exactLot(entry.lot_id, quantity) }),
        })
      }
    }
    return intents
  }
  return ordered.map((entry): Intent => {
    const quantity = toBigIntValue(entry.quantity_micro)
    return quantity > 0n
      ? {
          op: 'out',
          itemId: entry.item_id,
          locationId: entry.location_id,
          quantity,
          ...(entry.lot_id === null ? {} : { pick: exactLot(entry.lot_id, quantity) }),
        }
      : {
          op: 'in',
          itemId: entry.item_id,
          locationId: entry.location_id,
          quantity: -quantity,
          value: -toBigIntValue(entry.value_minor),
          ...(entry.lot_id === null
            ? {}
            : {
                lot: { id: entry.lot_id },
                ...(entry.lot_value_minor === null
                  ? {}
                  : { lotValue: -toBigIntValue(entry.lot_value_minor) }),
              }),
        }
  })
}

/** A reversal takes back the lot the move used, even one that has since expired. */
function exactLot(lotId: string, quantity: bigint): LotPicking {
  return { lots: [{ lotId, quantity }], allowExpired: true }
}
