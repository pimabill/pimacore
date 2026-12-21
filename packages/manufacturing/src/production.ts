import { catalogApi } from '@pimacore/catalog'
import {
  type CommandContext,
  defineCommand,
  defineQuery,
  ErpError,
  invalidInput,
  knownErrorCodes,
  Money,
  newId,
  optionalDep,
  type PublicOperations,
  s,
  useDeps,
} from '@pimacore/core'
import { EXPIRY_REQUIRED, type InventoryInternal, inventoryApi } from '@pimacore/inventory'
import { type LedgerInternal, ledgerApi } from '@pimacore/ledger'
import { settingsApi } from '@pimacore/settings'
import { goods } from './goods'
import { type DirectRecipe, directNeeds, notFoundBom } from './graph'
import { fromMicro, toMicro } from './quantity'
import { ManufacturingStore, type ProductionOrderRow, rowToOrder } from './store'
import type { ProductionOrder } from './types'

/** The code for completing or reversing an order that is not in a state that allows it. */
export const PRODUCTION_ORDER_STATE = 'PRODUCTION_ORDER_STATE'
/** The code for production that needs an account (work in progress, overhead) that is not set. */
export const PRODUCTION_ACCOUNT_REQUIRED = 'PRODUCTION_ACCOUNT_REQUIRED'

/** Accounts for production, read from settings when the command does not name them. */
export const PRODUCTION_SETTINGS = {
  wip: 'manufacturing.wip_account_id',
  overhead: 'manufacturing.overhead_account_id',
  waste: 'manufacturing.waste_account_id',
} as const

const SOURCE_TYPE = 'production_order'
const today = (cx: CommandContext) => cx.runtime.clock.now().toISOString().slice(0, 10)

function needInventory(cx: CommandContext): {
  inventory: InventoryInternal
  ledger: LedgerInternal
} {
  const inventory = optionalDep(cx.runtime, inventoryApi)
  const ledger = optionalDep(cx.runtime, ledgerApi)
  if (inventory === undefined || ledger === undefined) {
    throw new ErpError({
      code: knownErrorCodes.MODULE_INVALID,
      message:
        'Production orders move stock and post to the ledger, and one of those modules is not installed.',
      fix: 'Install inventory() and ledger() with manufacturing().',
    })
  }
  return { inventory, ledger }
}

async function setting(cx: CommandContext, key: string): Promise<string | null> {
  const settings = optionalDep(cx.runtime, settingsApi)
  if (settings === undefined) return null
  const value = await settings.get(cx.ctx, key)
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/** Half-up on non-negative operands: `value × part ÷ whole`. */
function share(value: bigint, part: bigint, whole: bigint): bigint {
  if (whole === 0n) return 0n
  return (value * part * 2n + whole) / (whole * 2n)
}

function wrongState(order: ProductionOrderRow, wanted: string, fix: string): ErpError {
  return new ErpError({
    code: PRODUCTION_ORDER_STATE,
    message: `Production order ${order.number} is ${order.status}; only a ${wanted} order can be used for this.`,
    fix,
    details: { orderId: order.id, status: order.status },
  })
}

function keyConflict(order: ProductionOrderRow, key: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
    message: `Production order ${order.number} was already handled with a different key or request than ${key}.`,
    fix: 'Reuse the original request and key to get the same result, or leave the order as it is.',
    details: { orderId: order.id, key },
  })
}

export const planProduction = defineCommand({
  name: 'manufacturing.order.plan',
  permission: 'manufacturing.write',
  description:
    'Plan a run of an item’s recipe at a location. The recipe version is fixed now: the given one, or the item’s active version. Idempotent on idempotencyKey.',
  input: s.object({
    itemId: s.id(),
    bomId: s.id().optional(),
    locationId: s.id(),
    quantity: s.decimal({ positive: true }),
    number: s.string({ min: 1, max: 64 }).optional(),
    idempotencyKey: s.string({ min: 1, max: 191 }),
  }),
  async handler(cx, input): Promise<ProductionOrder> {
    const { catalog } = useDeps(cx.runtime, { catalog: catalogApi })
    const quantity = fromMicro(toMicro(input.quantity, 'quantity'))
    if (toMicro(quantity, 'quantity') <= 0n) {
      throw invalidInput('quantity must be more than zero.', { path: 'quantity' })
    }
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    const same = (row: ProductionOrderRow, bomId: string | undefined) =>
      row.item_id === input.itemId &&
      row.location_id === input.locationId &&
      row.planned_quantity === quantity &&
      (bomId === undefined || row.bom_id === bomId) &&
      (input.number === undefined || row.number === input.number.trim())
    const replay = (row: ProductionOrderRow): ProductionOrder => {
      if (!same(row, input.bomId)) throw keyConflict(row, input.idempotencyKey)
      cx.unchanged('idempotent replay')
      return rowToOrder(row)
    }
    const prior = await store.orderByKey(input.idempotencyKey)
    if (prior !== undefined) return replay(prior)

    const item = await goods(catalog, cx, input.itemId, 'makes')
    const bom =
      input.bomId === undefined ? await store.activeBom(item.id) : await store.bom(input.bomId)
    if (bom === undefined) throw notFoundBom(item.id)
    if (bom.item_id !== item.id) {
      throw invalidInput(
        `Bill of materials ${bom.id} is a recipe for another item.`,
        { path: 'bomId' },
        'Use a version of this item’s own recipe, or leave bomId out for the active version.',
      )
    }
    const number =
      input.number?.trim() ??
      `PO-${(await cx.runtime.sequences.next(cx.ctx, 'manufacturing.production_order')).toString().padStart(6, '0')}`
    const now = cx.runtime.clock.now()
    const row: ProductionOrderRow = {
      tenant_id: store.tenantId,
      id: newId(now.getTime()),
      number,
      bom_id: bom.id,
      item_id: item.id,
      location_id: input.locationId,
      planned_quantity: quantity,
      status: 'planned',
      produced_quantity: '0',
      waste_quantity: '0',
      overhead_minor: 0n,
      currency: null,
      lot_code: null,
      completed_on: null,
      issue_move_id: null,
      receipt_move_id: null,
      overhead_journal_id: null,
      waste_journal_id: null,
      idempotency_key: input.idempotencyKey,
      completion_key: null,
      reversal_key: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    }
    if (!(await store.insertOrder(row))) {
      const raced = await store.orderByKey(input.idempotencyKey)
      if (raced !== undefined) return replay(raced)
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Production order number ${number} is already used.`,
        fix: 'Give the order a different number, or leave it out for the next one.',
        details: { number },
      })
    }
    cx.audit({
      action: 'manufacturing.order.planned',
      entityType: 'mfg_production_order',
      entityId: row.id,
      changes: {
        number: { from: null, to: number },
        item_id: { from: null, to: item.id },
        bom_id: { from: null, to: bom.id },
        planned_quantity: { from: null, to: quantity },
      },
    })
    cx.emit({
      type: 'manufacturing.order.planned',
      payload: { orderId: row.id, number, itemId: item.id, bomId: bom.id, quantity },
      aggregateType: 'mfg_production_order',
      aggregateId: row.id,
    })
    return rowToOrder(row)
  },
})

export const completeProduction = defineCommand({
  name: 'manufacturing.order.complete',
  permission: 'manufacturing.produce',
  description:
    'Complete a planned order in one step: take the recipe’s components out of the location (lots by the usual picking rules, debited to work in progress), then bring the finished goods in at the components’ cost plus overhead, divided by the good quantity. Waste stays in the cost of the good output unless a waste account is set. Work in progress nets to zero. Nothing is written if any component is short. Idempotent on idempotencyKey.',
  input: s.object({
    orderId: s.id(),
    producedQuantity: s.decimal({ positive: true }),
    wasteQuantity: s.decimal({ nonNegative: true }).optional(),
    extraComponents: s
      .array(s.object({ itemId: s.id(), quantity: s.decimal({ positive: true }) }), {
        min: 1,
        max: 200,
      })
      .optional(),
    overhead: s.money().optional(),
    lot: s.string({ min: 1, max: 64 }).optional(),
    expiresOn: s.date().optional(),
    occurredOn: s.date().optional(),
    wipAccountId: s.id().optional(),
    overheadAccountId: s.id().optional(),
    wasteAccountId: s.id().optional(),
    idempotencyKey: s.string({ min: 1, max: 191 }),
  }),
  async handler(cx, input): Promise<ProductionOrder> {
    const { inventory, ledger } = needInventory(cx)
    const occurredOn = input.occurredOn ?? today(cx)
    const goodMicro = toMicro(input.producedQuantity, 'producedQuantity')
    const wasteMicro = toMicro(input.wasteQuantity ?? '0', 'wasteQuantity')
    if (goodMicro <= 0n) {
      throw invalidInput('producedQuantity must be more than zero.', { path: 'producedQuantity' })
    }
    const overhead = input.overhead?.amount ?? 0n
    if (overhead < 0n) {
      throw invalidInput('overhead cannot be negative.', { path: 'overhead' })
    }

    // Lock order: the period first, then the order, then stock, then accounts.
    await ledger.lockPeriod(cx.ctx, occurredOn)
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    const order = await store.order(input.orderId, true)
    if (order.status === 'completed') {
      if (
        order.completion_key !== input.idempotencyKey ||
        toMicro(order.produced_quantity) !== goodMicro ||
        toMicro(order.waste_quantity) !== wasteMicro
      ) {
        throw keyConflict(order, input.idempotencyKey)
      }
      cx.unchanged('idempotent replay')
      return rowToOrder(order)
    }
    if (order.status !== 'planned') {
      throw wrongState(order, 'planned', 'Plan a new order for another run.')
    }

    const wip = input.wipAccountId ?? (await setting(cx, PRODUCTION_SETTINGS.wip))
    if (wip === null) {
      throw new ErpError({
        code: PRODUCTION_ACCOUNT_REQUIRED,
        message: 'Production needs a work in progress account.',
        fix: `Set ${PRODUCTION_SETTINGS.wip} in settings, or pass wipAccountId.`,
        details: { setting: PRODUCTION_SETTINGS.wip },
      })
    }
    const overheadAccount =
      input.overheadAccountId ?? (await setting(cx, PRODUCTION_SETTINGS.overhead))
    if (overhead > 0n && overheadAccount === null) {
      throw new ErpError({
        code: PRODUCTION_ACCOUNT_REQUIRED,
        message: 'Overhead needs an account to credit.',
        fix: `Set ${PRODUCTION_SETTINGS.overhead} in settings, pass overheadAccountId, or leave the overhead out.`,
        details: { setting: PRODUCTION_SETTINGS.overhead },
      })
    }
    const wasteAccount = input.wasteAccountId ?? (await setting(cx, PRODUCTION_SETTINGS.waste))

    // What the recipe needs for everything started, good or lost, and what was used beyond it.
    const bom = await store.bom(order.bom_id)
    const recipe: DirectRecipe = {
      outputMicro: toMicro(bom.output_quantity),
      lines: (await store.lines(bom.id)).map((line) => ({
        itemId: line.component_item_id,
        baseMicro: toMicro(line.base_quantity),
        scrapMicro: toMicro(line.scrap_percent),
      })),
    }
    const needs = directNeeds(recipe, goodMicro + wasteMicro)
    const extras = new Map<string, bigint>()
    for (const [index, extra] of (input.extraComponents ?? []).entries()) {
      const micro = toMicro(extra.quantity, `extraComponents[${index}].quantity`)
      extras.set(extra.itemId, (extras.get(extra.itemId) ?? 0n) + micro)
    }
    const { catalog } = useDeps(cx.runtime, { catalog: catalogApi })
    for (const itemId of extras.keys()) await goods(catalog, cx, itemId, 'uses')
    const taken = new Map(needs)
    for (const [itemId, micro] of extras) taken.set(itemId, (taken.get(itemId) ?? 0n) + micro)

    const source = { type: SOURCE_TYPE, id: order.id }
    const issue = await inventory.issue(cx, {
      locationId: order.location_id,
      lines: [...taken.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([itemId, micro]) => ({ itemId, quantity: fromMicro(micro) })),
      debitAccountId: wip,
      source,
      occurredOn,
      reference: order.number,
      idempotencyKey: `production-order:${order.id}:issue`,
    })
    const currency = issue.currency
    if (input.overhead !== undefined && overhead > 0n && input.overhead.currency !== currency) {
      throw invalidInput(
        `The components are valued in ${currency}; the overhead is in ${input.overhead.currency}.`,
        { path: 'overhead' },
        `Give the overhead in ${currency}.`,
      )
    }
    const costOf = new Map<string, bigint>()
    for (const line of issue.lines) {
      costOf.set(line.itemId, (costOf.get(line.itemId) ?? 0n) - line.value.amount)
    }
    const componentsValue = [...costOf.values()].reduce((sum, value) => sum + value, 0n)

    // Cost of waste, only when there is an account to expense it to.
    let wasteValue = 0n
    if (wasteAccount !== null) {
      let extraValue = 0n
      for (const [itemId, micro] of extras) {
        extraValue += share(costOf.get(itemId) ?? 0n, micro, taken.get(itemId) ?? micro)
      }
      const regular = componentsValue - extraValue + overhead
      wasteValue = extraValue + share(regular, wasteMicro, goodMicro + wasteMicro)
    }
    const goodValue = componentsValue + overhead - wasteValue

    // The finished goods' lot and expiry.
    const [stock] = await inventory.items(cx, [order.item_id])
    const tracking = stock?.tracking ?? 'none'
    let lot: string | undefined
    let expiresOn = input.expiresOn
    if (tracking === 'none') {
      if (input.lot !== undefined || input.expiresOn !== undefined) {
        throw invalidInput(
          'This item is not kept by lot, so it takes no lot or expiry.',
          { path: input.lot === undefined ? 'expiresOn' : 'lot' },
          'Remove lot and expiresOn, or set the item’s tracking with inventory.setTracking.',
        )
      }
    } else {
      lot = input.lot?.trim() ?? order.number
      if (tracking === 'lot_expiry' && expiresOn === undefined) {
        const lotIds = [
          ...new Set(issue.lines.flatMap((line) => (line.lotId === null ? [] : [line.lotId]))),
        ]
        const dates = (lotIds.length === 0 ? [] : await inventory.lotExpiries(cx, lotIds))
          .flatMap((entry) => (entry.expiresOn === null ? [] : [entry.expiresOn]))
          .sort()
        expiresOn = dates[0]
        if (expiresOn === undefined) {
          throw new ErpError({
            code: EXPIRY_REQUIRED,
            message: `Item ${order.item_id} expires, and none of the components used has an expiry date to carry over.`,
            fix: 'Give expiresOn when completing the order.',
            details: { orderId: order.id, itemId: order.item_id },
          })
        }
      }
    }

    const receipt = await inventory.receive(cx, {
      locationId: order.location_id,
      lines: [
        {
          itemId: order.item_id,
          quantity: fromMicro(goodMicro),
          value: Money.of(goodValue, currency),
          ...(lot === undefined ? {} : { lot }),
          ...(expiresOn === undefined ? {} : { expiresOn }),
        },
      ],
      creditAccountId: wip,
      source,
      occurredOn,
      reference: order.number,
      idempotencyKey: `production-order:${order.id}:receipt`,
    })

    let overheadJournalId: string | null = null
    if (overhead > 0n && overheadAccount !== null) {
      const amount = Money.of(overhead, currency)
      overheadJournalId = (
        await ledger.post(cx.ctx, {
          occurredOn,
          currency,
          lines: [
            { accountId: wip, amount },
            { accountId: overheadAccount, amount: amount.negate() },
          ],
          series: 'MFG',
          source,
          idempotencyKey: `production-order:${order.id}:overhead`,
          memo: `Overhead of production order ${order.number}`,
        })
      ).journal.id
    }
    let wasteJournalId: string | null = null
    if (wasteValue > 0n && wasteAccount !== null) {
      const amount = Money.of(wasteValue, currency)
      wasteJournalId = (
        await ledger.post(cx.ctx, {
          occurredOn,
          currency,
          lines: [
            { accountId: wasteAccount, amount },
            { accountId: wip, amount: amount.negate() },
          ],
          series: 'MFG',
          source,
          idempotencyKey: `production-order:${order.id}:waste`,
          memo: `Waste of production order ${order.number}`,
        })
      ).journal.id
    }

    const updatedAt = cx.runtime.clock.now().toISOString()
    const patch = {
      status: 'completed',
      produced_quantity: fromMicro(goodMicro),
      waste_quantity: fromMicro(wasteMicro),
      overhead_minor: overhead,
      currency,
      lot_code: lot ?? null,
      completed_on: occurredOn,
      issue_move_id: issue.id,
      receipt_move_id: receipt.id,
      overhead_journal_id: overheadJournalId,
      waste_journal_id: wasteJournalId,
      completion_key: input.idempotencyKey,
      updated_at: updatedAt,
    } as const
    await store.updateOrder(order.id, patch)
    cx.audit({
      action: 'manufacturing.order.completed',
      entityType: 'mfg_production_order',
      entityId: order.id,
      changes: {
        status: { from: 'planned', to: 'completed' },
        produced_quantity: { from: '0', to: patch.produced_quantity },
        waste_quantity: { from: '0', to: patch.waste_quantity },
        components_value_minor: { from: null, to: componentsValue.toString() },
        overhead_minor: { from: '0', to: overhead.toString() },
        waste_value_minor: { from: null, to: wasteValue.toString() },
        good_value_minor: { from: null, to: goodValue.toString() },
        issue_move_id: { from: null, to: issue.id },
        receipt_move_id: { from: null, to: receipt.id },
      },
    })
    cx.emit({
      type: 'manufacturing.order.completed',
      payload: {
        orderId: order.id,
        number: order.number,
        itemId: order.item_id,
        producedQuantity: patch.produced_quantity,
        wasteQuantity: patch.waste_quantity,
        goodValue: goodValue.toString(),
        currency,
        issueMoveId: issue.id,
        receiptMoveId: receipt.id,
      },
      aggregateType: 'mfg_production_order',
      aggregateId: order.id,
    })
    return rowToOrder({ ...order, ...patch, overhead_minor: BigInt(overhead) })
  },
})

export const reverseProduction = defineCommand({
  name: 'manufacturing.order.reverse',
  permission: 'manufacturing.produce',
  description:
    'Undo a completed order in one step: the finished goods leave and the components come back with the value they left with, through stock reversals, and any overhead or waste entries are reversed. Refused when the finished goods are no longer there. A completed order is reversed once. Idempotent on idempotencyKey.',
  input: s.object({
    orderId: s.id(),
    reason: s.string({ min: 1, max: 255 }),
    occurredOn: s.date().optional(),
    idempotencyKey: s.string({ min: 1, max: 191 }),
  }),
  async handler(cx, input): Promise<ProductionOrder> {
    const { inventory, ledger } = needInventory(cx)
    const occurredOn = input.occurredOn ?? today(cx)
    await ledger.lockPeriod(cx.ctx, occurredOn)
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    const order = await store.order(input.orderId, true)
    if (order.status === 'reversed') {
      if (order.reversal_key !== input.idempotencyKey)
        throw keyConflict(order, input.idempotencyKey)
      cx.unchanged('idempotent replay')
      return rowToOrder(order)
    }
    if (
      order.status !== 'completed' ||
      order.issue_move_id === null ||
      order.receipt_move_id === null
    ) {
      throw wrongState(
        order,
        'completed',
        'Complete the order first; a planned order has nothing to undo.',
      )
    }
    const prefix = `production-order:${order.id}:reverse`
    // The goods go first: if they are gone already, nothing else is touched.
    await inventory.reverse(cx, order.receipt_move_id, {
      reason: input.reason,
      occurredOn,
      idempotencyKey: `${prefix}:receipt`,
    })
    await inventory.reverse(cx, order.issue_move_id, {
      reason: input.reason,
      occurredOn,
      idempotencyKey: `${prefix}:issue`,
    })
    if (order.overhead_journal_id !== null) {
      await ledger.reverse(cx.ctx, order.overhead_journal_id, {
        occurredOn,
        idempotencyKey: `${prefix}:overhead`,
      })
    }
    if (order.waste_journal_id !== null) {
      await ledger.reverse(cx.ctx, order.waste_journal_id, {
        occurredOn,
        idempotencyKey: `${prefix}:waste`,
      })
    }
    const patch = {
      status: 'reversed',
      reversal_key: input.idempotencyKey,
      updated_at: cx.runtime.clock.now().toISOString(),
    } as const
    await store.updateOrder(order.id, patch)
    cx.audit({
      action: 'manufacturing.order.reversed',
      entityType: 'mfg_production_order',
      entityId: order.id,
      changes: {
        status: { from: 'completed', to: 'reversed' },
        reason: { from: null, to: input.reason },
      },
    })
    cx.emit({
      type: 'manufacturing.order.reversed',
      payload: {
        orderId: order.id,
        number: order.number,
        itemId: order.item_id,
        reason: input.reason,
      },
      aggregateType: 'mfg_production_order',
      aggregateId: order.id,
    })
    return rowToOrder({ ...order, ...patch })
  },
})

export const getProductionOrder = defineQuery({
  name: 'manufacturing.order.get',
  permission: 'manufacturing.read',
  description: 'One production order.',
  input: s.object({ orderId: s.id() }),
  async handler(cx, input): Promise<ProductionOrder> {
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    return rowToOrder(await store.order(input.orderId))
  },
})

export const listProductionOrders = defineQuery({
  name: 'manufacturing.order.list',
  permission: 'manufacturing.read',
  description: 'Production orders by number, optionally for one item or one status.',
  input: s.object({
    itemId: s.id().optional(),
    status: s.enum(['planned', 'completed', 'reversed'] as const).optional(),
  }),
  async handler(cx, input): Promise<ProductionOrder[]> {
    const store = await ManufacturingStore.open(cx.runtime, cx.ctx)
    const rows = await store.orders({
      ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
      ...(input.status === undefined ? {} : { status: input.status }),
    })
    return rows.map(rowToOrder)
  },
})

export const productionCommands = [planProduction, completeProduction, reverseProduction] as const
export const productionQueries = [getProductionOrder, listProductionOrders] as const

/** The production order operations by name, with their input and result types, for typed clients. */
export type ProductionOperations = PublicOperations<
  (typeof productionCommands)[number] | (typeof productionQueries)[number]
>
