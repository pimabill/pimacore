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
import { toBigIntValue } from '@pimacore/storage'
import { fromMicro } from './quantity'
import { InventoryStore, type ItemRow, type MoveLineRow, type MoveRow, rowToMove } from './store'
import type { Move, MoveKind } from './types'

/** The code for a movement that would take more stock out of a location than it holds. */
export const INSUFFICIENT_STOCK = 'INSUFFICIENT_STOCK'

/** What the user typed for a line given in one of the item's units. */
export interface Entered {
  readonly unit: string
  /** Unsigned, as typed. */
  readonly quantity: string
}

/**
 * What a move does to one item at one location. `in` adds stock at a known
 * value; `out` takes stock at the moving-average cost; `set` brings a
 * location to a counted quantity; `shift` moves stock between locations
 * without changing its value.
 */
export type Intent =
  | {
      readonly op: 'in'
      readonly itemId: string
      readonly locationId: string
      readonly quantity: bigint
      readonly value: bigint
      readonly entered?: Entered
    }
  | {
      readonly op: 'out'
      readonly itemId: string
      readonly locationId: string
      readonly quantity: bigint
      readonly entered?: Entered
    }
  | {
      readonly op: 'set'
      readonly itemId: string
      readonly locationId: string
      readonly counted: bigint
      readonly unitCost: Money | null
      /** The count as typed; the line holds the variance. */
      readonly entered?: Entered
    }
  | {
      readonly op: 'shift'
      readonly itemId: string
      readonly fromLocationId: string
      readonly toLocationId: string
      readonly quantity: bigint
      readonly entered?: Entered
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
  ) => {
    lines.push({
      ...entered,
      tenant_id: store.tenantId,
      move_id: moveId,
      item_id: itemId,
      location_id: locationId,
      quantity_micro: quantity,
      value_minor: value,
    })
  }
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
  ) => {
    const balance = await balanceOf(itemId, locationId)
    balance.quantity += quantity
    state.quantity += quantity
    state.value += value
    line(itemId, locationId, quantity, value, entered)
  }

  for (const intent of spec.intents) {
    const state = items.get(intent.itemId)
    if (state === undefined) throw notTracked(intent.itemId)
    switch (intent.op) {
      case 'in':
        await put(
          state,
          intent.itemId,
          intent.locationId,
          intent.quantity,
          intent.value,
          typed(intent.entered, false),
        )
        break
      case 'out':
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
        line(
          intent.itemId,
          intent.fromLocationId,
          -intent.quantity,
          0n,
          typed(intent.entered, true),
        )
        line(intent.itemId, intent.toLocationId, intent.quantity, 0n, typed(intent.entered, false))
        break
      }
      case 'set': {
        const balance = await balanceOf(intent.itemId, intent.locationId)
        const variance = intent.counted - balance.quantity
        if (variance < 0n) {
          await take(
            state,
            intent.itemId,
            intent.locationId,
            -variance,
            typed(intent.entered, false),
          )
        } else if (variance > 0n) {
          let value: bigint
          if (state.quantity > 0n) {
            value = (state.value * variance * 2n + state.quantity) / (state.quantity * 2n)
          } else if (intent.unitCost !== null) {
            if (intent.unitCost.currency !== state.row.currency) {
              throw invalidInput(
                `Item ${intent.itemId} is kept in ${state.row.currency}; the unit cost is in ${intent.unitCost.currency}.`,
              )
            }
            value = intent.unitCost.timesDecimal(fromMicro(variance), 'half-up').amount
          } else {
            throw invalidInput(
              `The count finds ${fromMicro(variance)} of item ${intent.itemId}, which has no stock and so no average cost.`,
              { itemId: intent.itemId },
              'Give a unitCost on the count line for stock found where the books show none.',
            )
          }
          await put(
            state,
            intent.itemId,
            intent.locationId,
            variance,
            value,
            typed(intent.entered, false),
          )
        }
        break
      }
    }
  }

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
  for (const [key, balance] of balances) {
    const [itemId = '', locationId = ''] = key.split('\u0000')
    await store.setBalance(itemId, locationId, balance.quantity, balance.exists)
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
        })
      }
    }
    return intents
  }
  return ordered.map((entry): Intent => {
    const quantity = toBigIntValue(entry.quantity_micro)
    return quantity > 0n
      ? { op: 'out', itemId: entry.item_id, locationId: entry.location_id, quantity }
      : {
          op: 'in',
          itemId: entry.item_id,
          locationId: entry.location_id,
          quantity: -quantity,
          value: -toBigIntValue(entry.value_minor),
        }
  })
}
