import { catalogApi, itemUnitUsageApi } from '@pimacore/catalog'
import {
  type CommandContext,
  type Ctx,
  defineCommand,
  defineQuery,
  ErpError,
  type EventHandler,
  invalidInput,
  knownErrorCodes,
  type ModuleRuntime,
  Money,
  newId,
  optionalDep,
  type PublicOperations,
  provide,
  s,
  useDeps,
} from '@pimacore/core'
import { documentsApi } from '@pimacore/documents'
import { ledgerApi } from '@pimacore/ledger'
import { settingGuardApi, settingsApi } from '@pimacore/settings'
import { toBigIntValue, toBoolValue } from '@pimacore/storage'
import { COSTING_SETTING, costingLocked, costingOf, parseCosting } from './costing'
import {
  applyMove,
  type Entered,
  type Intent,
  LOT_REQUIRED,
  type LotPicking,
  type LotRef,
  reversalIntents,
  SHORTFALL_NOT_OPEN,
  TRACKING_LOCKED,
} from './engine'
import type { InventoryInternal } from './internal'
import { fromMicro, toMicro } from './quantity'
import {
  InventoryStore,
  type ItemRow,
  type LotRow,
  type MoveRow,
  rowToLocation,
  rowToMove,
  rowToShortfall,
  rowToStockItem,
} from './store'
import type {
  InventoryIssue,
  InventoryModuleOptions,
  InventoryVerifyResult,
  Location,
  LotStock,
  Move,
  QuantityLine,
  Shortfall,
  ShortfallPolicy,
  StockItem,
  StockLevel,
} from './types'

export const inventoryDeps = { ledger: ledgerApi, catalog: catalogApi } as const

type AccountRole = 'inventory' | 'cogs' | 'adjustment' | 'purchases' | 'clearing' | 'shortage'

const SETTING_KEYS: Record<AccountRole, string> = {
  inventory: 'inventory.asset_account_id',
  cogs: 'inventory.cogs_account_id',
  adjustment: 'inventory.adjustment_account_id',
  purchases: 'inventory.purchases_account_id',
  clearing: 'inventory.shortfall_clearing_account_id',
  shortage: 'inventory.shortage_account_id',
}

const ROLE_NAMES: Record<AccountRole, string> = {
  inventory: 'inventory',
  cogs: 'cogs',
  adjustment: 'adjustment',
  purchases: 'purchases',
  clearing: 'stock shortfall clearing',
  shortage: 'stock shortage',
}

async function setting(runtime: ModuleRuntime, ctx: Ctx, key: string): Promise<string | null> {
  const settings = optionalDep(runtime, settingsApi)
  if (settings === undefined) return null
  const value = await settings.get(ctx, key)
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function accountResolver(options: InventoryModuleOptions) {
  const fallback: Record<AccountRole, string | undefined> = {
    inventory: options.accounts?.inventoryAccountId,
    cogs: options.accounts?.cogsAccountId,
    adjustment: options.accounts?.adjustmentAccountId,
    purchases: options.accounts?.purchasesAccountId,
    clearing: options.accounts?.shortfallClearingAccountId,
    shortage: options.accounts?.shortageAccountId,
  }
  return async (cx: CommandContext, role: AccountRole): Promise<string> => {
    const id = (await setting(cx.runtime, cx.ctx, SETTING_KEYS[role])) ?? fallback[role]
    if (id === undefined) {
      throw invalidInput(
        `Stock moves need the ${ROLE_NAMES[role]} account.`,
        { setting: SETTING_KEYS[role] },
        `Set ${SETTING_KEYS[role]} in settings, pass the account on the move, or configure inventory({ accounts }).`,
      )
    }
    return id
  }
}

type Accounts = (cx: CommandContext, role: AccountRole) => Promise<string>

/** The accounts a shortfall moves value through: its clearing liability, and cost of sale for what a settling differs by. */
const shortfallAccountsOf = (cx: CommandContext, account: Accounts) => ({
  clearing: () => account(cx, 'clearing'),
  cost: () => account(cx, 'cogs'),
})

/** What invoices do when they sell more than the stock holds: `inventory.document_shortfall`, `reject` unless set to `record`. */
async function documentShortfall(runtime: ModuleRuntime, ctx: Ctx): Promise<ShortfallPolicy> {
  const value = await setting(runtime, ctx, 'inventory.document_shortfall')
  if (value === null || value === 'reject') return 'reject'
  if (value === 'record') return 'record'
  throw invalidInput(
    `inventory.document_shortfall must be reject or record, not ${value}.`,
    { setting: 'inventory.document_shortfall' },
    'Set inventory.document_shortfall to reject or record.',
  )
}

const today = (cx: { runtime: ModuleRuntime }) => cx.runtime.clock.now().toISOString().slice(0, 10)
const optionalText = (value: string | undefined) =>
  value === undefined || value.trim().length === 0 ? null : value.trim()

const unitName = s.string({ min: 1, max: 32 }).optional()
const lotCode = s.string({ min: 1, max: 64 })
const TRACKINGS = ['none', 'lot', 'lot_expiry'] as const
const quantityLine = s.object({
  itemId: s.id(),
  quantity: s.decimal({ positive: true }).optional(),
  unit: unitName,
  lots: s
    .array(s.object({ lotId: s.id(), quantity: s.decimal({ positive: true }) }), {
      min: 1,
      max: 200,
    })
    .optional(),
  pick: s.enum(['fefo', 'fifo'] as const).optional(),
  allowExpired: s.boolean().optional(),
})

/**
 * A line's quantity in micro base units. Without a unit it is already in the
 * base unit. With one, the catalog converts it exactly, and what the user
 * typed is kept beside the result.
 */
async function baseQuantity(
  cx: CommandContext,
  line: { itemId: string; unit?: string | undefined },
  quantity: string,
  path: string,
): Promise<{ micro: bigint; entered?: Entered }> {
  if (line.unit === undefined) return { micro: toMicro(quantity, path) }
  const { catalog } = useDeps(cx.runtime, inventoryDeps)
  const base = await catalog.toBase(cx.ctx, line.itemId, quantity, line.unit)
  return { micro: toMicro(base, path), entered: { unit: line.unit.trim(), quantity } }
}

/** The lot a receipt or count line names, from its code and expiry. */
function lotRef(
  line: { lot?: string | undefined; expiresOn?: string | undefined },
  path: string,
): LotRef | undefined {
  if (line.lot === undefined) {
    if (line.expiresOn !== undefined) {
      throw invalidInput(
        'An expiry date belongs to a lot, so give the lot code too.',
        { path: `${path}.lot` },
        'Add lot to the line, or remove expiresOn.',
      )
    }
    return undefined
  }
  return { code: line.lot.trim(), expiresOn: line.expiresOn ?? null }
}

/**
 * An issue or transfer line as a quantity in micro base units, with the
 * lots it names or the rule to pick them by. Lots are converted to the base
 * unit one by one, so each keeps what was typed for it.
 */
async function outQuantity(
  cx: CommandContext,
  line: QuantityLine,
  path: string,
): Promise<{ micro: bigint; entered?: Entered; pick?: LotPicking }> {
  if (line.lots === undefined) {
    if (line.quantity === undefined) {
      throw invalidInput(
        `${path} needs a quantity, or the lots to take.`,
        { path: `${path}.quantity` },
        'Give quantity, or lots with a quantity each.',
      )
    }
    if (line.allowExpired === true) {
      throw invalidInput(
        'allowExpired applies only to lots you name, since expired lots are never picked automatically.',
        { path: `${path}.allowExpired` },
        'Name the expired lot in lots, or remove allowExpired.',
      )
    }
    const { micro, entered } = await baseQuantity(cx, line, line.quantity, `${path}.quantity`)
    return {
      micro,
      ...(entered === undefined ? {} : { entered }),
      ...(line.pick === undefined ? {} : { pick: { strategy: line.pick } }),
    }
  }
  if (line.pick !== undefined) {
    throw invalidInput(
      'A line names its lots or picks by a rule, not both.',
      { path: `${path}.pick` },
      'Remove pick, or remove lots.',
    )
  }
  const lots: { lotId: string; quantity: bigint; entered?: Entered }[] = []
  for (const [index, entry] of line.lots.entries()) {
    if (lots.some((other) => other.lotId === entry.lotId)) {
      throw invalidInput(
        `Lot ${entry.lotId} is named twice.`,
        { path: `${path}.lots[${index}].lotId` },
        'Name each lot once, with its total quantity.',
      )
    }
    const { micro, entered } = await baseQuantity(
      cx,
      line,
      entry.quantity,
      `${path}.lots[${index}].quantity`,
    )
    lots.push({
      lotId: entry.lotId,
      quantity: micro,
      ...(entered === undefined ? {} : { entered }),
    })
  }
  const micro = lots.reduce((sum, entry) => sum + entry.quantity, 0n)
  if (line.quantity !== undefined) {
    const stated = (await baseQuantity(cx, line, line.quantity, `${path}.quantity`)).micro
    if (stated !== micro) {
      throw invalidInput(
        `${path} says ${line.quantity} but its lots add up to ${fromMicro(micro)}.`,
        { path: `${path}.quantity` },
        'Leave quantity out when you name lots, or make it equal to their sum.',
      )
    }
  }
  return { micro, pick: { lots, allowExpired: line.allowExpired === true } }
}

/** The units a module's lines were entered in, so the catalog can refuse to remove one that is used. */
export const itemUnitUsage = provide(itemUnitUsageApi, (runtime) => ({
  isUsed: async (ctx: Ctx, itemId: string, unit: string) =>
    (await InventoryStore.open(runtime, ctx)).unitUsed(itemId, unit),
}))

/**
 * Keeps `inventory.costing` to the two methods, and refuses to change it once
 * the tenant has any stock move: those moves were valued by the old method.
 */
export const costingGuard = provide(settingGuardApi, (runtime) => ({
  lock: async (ctx: Ctx, key: string) => {
    if (key !== COSTING_SETTING) return false
    await (await InventoryStore.open(runtime, ctx)).lockCosting()
    return true
  },
  check: async (ctx: Ctx, key: string, value: unknown) => {
    if (key !== COSTING_SETTING) return
    const requested = parseCosting(value)
    const current = await costingOf(runtime, ctx, true)
    if (requested === current) return
    if (await (await InventoryStore.open(runtime, ctx)).hasMoves()) {
      throw costingLocked(current, requested)
    }
  },
}))
const SHORTFALL_POLICIES = ['reject', 'record'] as const
const moveBase = {
  occurredOn: s.date().optional(),
  reference: s.string({ max: 255 }).optional(),
  idempotencyKey: s.string({ min: 1, max: 191 }),
}

export const createLocation = defineCommand({
  name: 'inventory.location.create',
  permission: 'inventory.write',
  description: 'Create a place stock is kept, such as a warehouse, shop or van. Codes are unique.',
  input: s.object({ code: s.string({ min: 1, max: 64 }), name: s.string({ min: 1, max: 255 }) }),
  async handler(cx, input): Promise<Location> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    const row = {
      tenant_id: store.tenantId,
      id: newId(cx.runtime.clock.now().getTime()),
      code: input.code.trim(),
      name: input.name.trim(),
      active: true,
      created_at: cx.runtime.clock.now().toISOString(),
    }
    if (!(await store.insertLocation(row))) {
      throw invalidInput(
        `Location code ${row.code} is already used.`,
        { code: row.code },
        'Choose another code.',
      )
    }
    cx.audit({
      action: 'inventory.location.created',
      entityType: 'inventory_location',
      entityId: row.id,
      changes: { code: { from: null, to: row.code }, name: { from: null, to: row.name } },
    })
    cx.emit({
      type: 'inventory.location.created',
      payload: { locationId: row.id, code: row.code },
      aggregateType: 'inventory_location',
      aggregateId: row.id,
    })
    return rowToLocation(row)
  },
})

export const trackItem = defineCommand({
  name: 'inventory.item.track',
  permission: 'inventory.write',
  description:
    'Start tracking stock of a goods item, in the currency of its price. Services cannot be tracked. Tracking an item twice changes nothing.',
  input: s.object({ itemId: s.id() }),
  async handler(cx, input): Promise<StockItem> {
    const { catalog } = useDeps(cx.runtime, inventoryDeps)
    const item = await catalog.get(cx.ctx, input.itemId)
    if (item.kind === 'service') {
      throw invalidInput(
        `${item.code} is a service, and a service has no stock.`,
        { itemId: item.id, kind: item.kind },
        'Track goods only. If this item is goods, change its kind with catalog.item.update first.',
      )
    }
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    const now = cx.runtime.clock.now().toISOString()
    const row: ItemRow = {
      tenant_id: store.tenantId,
      item_id: item.id,
      currency: item.unitPrice.currency,
      quantity_micro: 0n,
      value_minor: 0n,
      tracking: 'none',
      created_at: now,
      updated_at: now,
      last_unit_cost_minor: null,
    }
    if (!(await store.insertItem(row))) {
      cx.unchanged('item already tracked')
      const existing = await store.item(item.id)
      return rowToStockItem(existing ?? row)
    }
    cx.audit({
      action: 'inventory.item.tracked',
      entityType: 'inventory_item',
      entityId: item.id,
      changes: { currency: { from: null, to: row.currency } },
    })
    cx.emit({
      type: 'inventory.item.tracked',
      payload: { itemId: item.id, currency: row.currency },
      aggregateType: 'inventory_item',
      aggregateId: item.id,
    })
    return rowToStockItem(row)
  },
})

export const setTracking = defineCommand({
  name: 'inventory.item.set_tracking',
  permission: 'inventory.write',
  description:
    'Choose how a tracked item’s stock is identified: none (one pool), lot (batches by code) or lot_expiry (batches with an expiry date). Allowed only while the item has no stock.',
  input: s.object({ itemId: s.id(), tracking: s.enum(TRACKINGS) }),
  async handler(cx, input): Promise<StockItem> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    const row = await store.item(input.itemId, true)
    if (row === undefined) {
      throw invalidInput(
        `Item ${input.itemId} is not tracked in inventory.`,
        { itemId: input.itemId },
        'Track the item with inventory.item.track before choosing how its stock is identified.',
      )
    }
    if (row.tracking === input.tracking) {
      cx.unchanged('tracking already set')
      return rowToStockItem(row)
    }
    if (toBigIntValue(row.quantity_micro) !== 0n) {
      throw new ErpError({
        code: TRACKING_LOCKED,
        message: `Item ${input.itemId} holds ${fromMicro(toBigIntValue(row.quantity_micro))}, so its tracking cannot change from ${row.tracking} to ${input.tracking}.`,
        fix: 'Issue or count the stock down to zero first, change the tracking, then receive the stock again with its lots.',
        details: { itemId: input.itemId, tracking: row.tracking, requested: input.tracking },
      })
    }
    const now = cx.runtime.clock.now().toISOString()
    await store.setTracking(input.itemId, input.tracking, now)
    cx.audit({
      action: 'inventory.item.tracking_changed',
      entityType: 'inventory_item',
      entityId: input.itemId,
      changes: { tracking: { from: row.tracking, to: input.tracking } },
    })
    cx.emit({
      type: 'inventory.item.tracking_changed',
      payload: { itemId: input.itemId, from: row.tracking, to: input.tracking },
      aggregateType: 'inventory_item',
      aggregateId: input.itemId,
    })
    return rowToStockItem({ ...row, tracking: input.tracking, updated_at: now })
  },
})

/** The commands that move stock. Built per `inventory(options)` for the configured accounts. */
export function inventoryOperations(options: InventoryModuleOptions = {}) {
  const account = accountResolver(options)

  const receive = defineCommand({
    name: 'inventory.stock.receive',
    permission: 'inventory.write',
    description:
      'Receive stock into a location at a unit cost. Debits the inventory account and credits creditAccountId, or the purchases account. Idempotent on idempotencyKey.',
    input: s.object({
      locationId: s.id(),
      lines: s.array(
        s.object({
          itemId: s.id(),
          quantity: s.decimal({ positive: true }),
          unit: unitName,
          unitCost: s.money(),
          lot: lotCode.optional(),
          expiresOn: s.date().optional(),
        }),
        { min: 1, max: 500 },
      ),
      creditAccountId: s.id().optional(),
      ...moveBase,
    }),
    async handler(cx, input): Promise<Move> {
      const intents: Intent[] = []
      for (const [index, entry] of input.lines.entries()) {
        if (entry.unitCost.amount < 0n) {
          throw invalidInput('A unit cost cannot be negative.', {
            path: `lines[${index}].unitCost`,
          })
        }
        const { micro, entered } = await baseQuantity(
          cx,
          entry,
          entry.quantity,
          `lines[${index}].quantity`,
        )
        const lot = lotRef(entry, `lines[${index}]`)
        intents.push({
          op: 'in',
          itemId: entry.itemId,
          locationId: input.locationId,
          quantity: micro,
          // The cost is per the unit the line was entered in, so the value is exact.
          value: entry.unitCost.timesDecimal(entry.quantity, 'half-up').amount,
          ...(entered === undefined ? {} : { entered }),
          ...(lot === undefined ? {} : { lot }),
        })
      }
      await checkCurrencies(
        cx,
        input.lines.map((entry) => ({ itemId: entry.itemId, currency: entry.unitCost.currency })),
      )
      return applyMove(cx, {
        kind: 'receipt',
        locationId: input.locationId,
        toLocationId: null,
        occurredOn: input.occurredOn ?? today(cx),
        reference: optionalText(input.reference),
        source: null,
        reversesMoveId: null,
        idempotencyKey: input.idempotencyKey,
        request: { op: 'receive', ...input },
        intents,
        counterAccount: async () => input.creditAccountId ?? account(cx, 'purchases'),
        inventoryAccount: () => account(cx, 'inventory'),
        shortfallAccounts: shortfallAccountsOf(cx, account),
        memo: `Stock received${optionalText(input.reference) === null ? '' : `: ${input.reference}`}`,
      })
    },
  })

  const issue = defineCommand({
    name: 'inventory.stock.issue',
    permission: 'inventory.write',
    description:
      'Take stock out of a location at its moving-average cost. Debits debitAccountId, or cost of goods sold, and credits inventory. With shortfall: "record" a line that asks for more than is there takes what is there and records the rest as a shortfall, instead of failing. Idempotent on idempotencyKey.',
    input: s.object({
      locationId: s.id(),
      lines: s.array(quantityLine, { min: 1, max: 500 }),
      debitAccountId: s.id().optional(),
      shortfall: s.enum(SHORTFALL_POLICIES).optional(),
      ...moveBase,
    }),
    async handler(cx, input): Promise<Move> {
      return applyMove(cx, {
        kind: 'issue',
        locationId: input.locationId,
        toLocationId: null,
        occurredOn: input.occurredOn ?? today(cx),
        reference: optionalText(input.reference),
        source: null,
        reversesMoveId: null,
        idempotencyKey: input.idempotencyKey,
        request: { op: 'issue', ...input },
        intents: await Promise.all(
          input.lines.map(async (entry, index): Promise<Intent> => {
            const { micro, entered, pick } = await outQuantity(cx, entry, `lines[${index}]`)
            return {
              op: 'out',
              itemId: entry.itemId,
              locationId: input.locationId,
              quantity: micro,
              ...(entered === undefined ? {} : { entered }),
              ...(pick === undefined ? {} : { pick }),
              ...(input.shortfall === undefined ? {} : { shortfall: input.shortfall }),
            }
          }),
        ),
        counterAccount: async () => input.debitAccountId ?? account(cx, 'cogs'),
        inventoryAccount: () => account(cx, 'inventory'),
        shortfallAccounts: shortfallAccountsOf(cx, account),
        memo: `Stock issued${optionalText(input.reference) === null ? '' : `: ${input.reference}`}`,
      })
    },
  })

  const transfer = defineCommand({
    name: 'inventory.stock.transfer',
    permission: 'inventory.write',
    description:
      'Move stock between locations. Value is unchanged, so nothing posts to the ledger. With shortfall: "record", a line the source cannot fill moves what it holds and records the rest as a shortfall there. Idempotent on idempotencyKey.',
    input: s.object({
      fromLocationId: s.id(),
      toLocationId: s.id(),
      lines: s.array(quantityLine, { min: 1, max: 500 }),
      shortfall: s.enum(SHORTFALL_POLICIES).optional(),
      ...moveBase,
    }),
    async handler(cx, input): Promise<Move> {
      if (input.fromLocationId === input.toLocationId) {
        throw invalidInput('A transfer needs two different locations.', { path: 'toLocationId' })
      }
      return applyMove(cx, {
        kind: 'transfer',
        locationId: input.fromLocationId,
        toLocationId: input.toLocationId,
        occurredOn: input.occurredOn ?? today(cx),
        reference: optionalText(input.reference),
        source: null,
        reversesMoveId: null,
        idempotencyKey: input.idempotencyKey,
        request: { op: 'transfer', ...input },
        intents: await Promise.all(
          input.lines.map(async (entry, index): Promise<Intent> => {
            const { micro, entered, pick } = await outQuantity(cx, entry, `lines[${index}]`)
            return {
              op: 'shift',
              itemId: entry.itemId,
              fromLocationId: input.fromLocationId,
              toLocationId: input.toLocationId,
              quantity: micro,
              ...(entered === undefined ? {} : { entered }),
              ...(pick === undefined ? {} : { pick }),
              ...(input.shortfall === undefined ? {} : { shortfall: input.shortfall }),
            }
          }),
        ),
        counterAccount: () => account(cx, 'adjustment'),
        inventoryAccount: () => account(cx, 'inventory'),
        shortfallAccounts: shortfallAccountsOf(cx, account),
        memo: 'Stock transfer',
      })
    },
  })

  const count = defineCommand({
    name: 'inventory.stock.count',
    permission: 'inventory.adjust',
    description:
      'Record a physical count at a location. Each difference from the books becomes a gain or loss at moving-average cost, posted against the adjustment account. Idempotent on idempotencyKey.',
    input: s.object({
      locationId: s.id(),
      lines: s.array(
        s.object({
          itemId: s.id(),
          counted: s.decimal({ nonNegative: true }),
          unit: unitName,
          unitCost: s.money().optional(),
          lot: lotCode.optional(),
          expiresOn: s.date().optional(),
        }),
        { min: 1, max: 1000 },
      ),
      ...moveBase,
    }),
    async handler(cx, input): Promise<Move> {
      const seen = new Set<string>()
      for (const [index, entry] of input.lines.entries()) {
        const key = `${entry.itemId}\u0000${entry.lot?.trim() ?? ''}`
        if (seen.has(key)) {
          throw invalidInput(
            entry.lot === undefined
              ? `Item ${entry.itemId} is counted twice.`
              : `Lot ${entry.lot} of item ${entry.itemId} is counted twice.`,
            { path: `lines[${index}].itemId` },
            'Count each item, or each lot of an item, once per location.',
          )
        }
        seen.add(key)
      }
      return applyMove(cx, {
        kind: 'count',
        locationId: input.locationId,
        toLocationId: null,
        occurredOn: input.occurredOn ?? today(cx),
        reference: optionalText(input.reference),
        source: null,
        reversesMoveId: null,
        idempotencyKey: input.idempotencyKey,
        request: { op: 'count', ...input },
        intents: await Promise.all(
          input.lines.map(async (entry, index): Promise<Intent> => {
            const { micro, entered } = await baseQuantity(
              cx,
              entry,
              entry.counted,
              `lines[${index}].counted`,
            )
            const lot = lotRef(entry, `lines[${index}]`)
            return {
              op: 'set',
              itemId: entry.itemId,
              locationId: input.locationId,
              counted: micro,
              unitCost: entry.unitCost ?? null,
              ...(entered === undefined ? {} : { entered }),
              ...(lot === undefined ? {} : { lot }),
            }
          }),
        ),
        counterAccount: () => account(cx, 'adjustment'),
        inventoryAccount: () => account(cx, 'inventory'),
        shortfallAccounts: shortfallAccountsOf(cx, account),
        memo: `Stock count${optionalText(input.reference) === null ? '' : `: ${input.reference}`}`,
      })
    },
  })

  const reverse = defineCommand({
    name: 'inventory.move.reverse',
    permission: 'inventory.write',
    description:
      'Undo a stock move. Stock that came in leaves at the current average cost; stock that went out returns at the value it left with; a transfer moves back. A move is reversed once.',
    input: s.object({
      moveId: s.id(),
      occurredOn: s.date().optional(),
      reason: s.string({ min: 1, max: 255 }),
      idempotencyKey: s.string({ min: 1, max: 191 }).optional(),
    }),
    async handler(cx, input): Promise<Move> {
      return reverseMove(cx, account, {
        moveId: input.moveId,
        occurredOn: input.occurredOn ?? today(cx),
        reason: input.reason,
        idempotencyKey: input.idempotencyKey ?? `inventory-reversal:${input.moveId}`,
      })
    },
  })

  const internal: InventoryInternal = {
    async issue(cx, input) {
      if (input.lines.length === 0) throw invalidInput('An issue needs at least one line.')
      return applyMove(cx, {
        kind: 'issue',
        locationId: input.locationId,
        toLocationId: null,
        occurredOn: input.occurredOn ?? today(cx),
        reference: optionalText(input.reference),
        source: input.source,
        reversesMoveId: null,
        idempotencyKey: input.idempotencyKey,
        request: { op: 'issue_for', ...input },
        intents: await Promise.all(
          input.lines.map(async (entry, index): Promise<Intent> => {
            const { micro, entered, pick } = await outQuantity(cx, entry, `lines[${index}]`)
            return {
              op: 'out',
              itemId: entry.itemId,
              locationId: input.locationId,
              quantity: micro,
              ...(entered === undefined ? {} : { entered }),
              ...(pick === undefined ? {} : { pick }),
            }
          }),
        ),
        counterAccount: async () => input.debitAccountId,
        inventoryAccount: () => account(cx, 'inventory'),
        shortfallAccounts: shortfallAccountsOf(cx, account),
        memo: `Stock issued${optionalText(input.reference) === null ? '' : `: ${input.reference}`}`,
      })
    },
    async receive(cx, input) {
      if (input.lines.length === 0) throw invalidInput('A receipt needs at least one line.')
      const intents: Intent[] = []
      for (const [index, entry] of input.lines.entries()) {
        if (entry.value.amount < 0n) {
          throw invalidInput('A line’s value cannot be negative.', {
            path: `lines[${index}].value`,
          })
        }
        const lot = lotRef(entry, `lines[${index}]`)
        intents.push({
          op: 'in',
          itemId: entry.itemId,
          locationId: input.locationId,
          quantity: toMicro(entry.quantity, `lines[${index}].quantity`),
          value: entry.value.amount,
          ...(lot === undefined ? {} : { lot }),
        })
      }
      await checkCurrencies(
        cx,
        input.lines.map((entry) => ({ itemId: entry.itemId, currency: entry.value.currency })),
      )
      return applyMove(cx, {
        kind: 'receipt',
        locationId: input.locationId,
        toLocationId: null,
        occurredOn: input.occurredOn ?? today(cx),
        reference: optionalText(input.reference),
        source: input.source,
        reversesMoveId: null,
        idempotencyKey: input.idempotencyKey,
        request: { op: 'receive_for', ...input },
        intents,
        counterAccount: async () => input.creditAccountId,
        inventoryAccount: () => account(cx, 'inventory'),
        shortfallAccounts: shortfallAccountsOf(cx, account),
        memo: `Stock received${optionalText(input.reference) === null ? '' : `: ${input.reference}`}`,
      })
    },
    reverse: (cx, moveId, input) =>
      reverseMove(cx, account, {
        moveId,
        occurredOn: input.occurredOn ?? today(cx),
        reason: input.reason,
        idempotencyKey: input.idempotencyKey,
      }),
    async items(cx, itemIds) {
      const store = await InventoryStore.open(cx.runtime, cx.ctx)
      return (await store.items([...itemIds])).map(rowToStockItem)
    },
    async lotExpiries(cx, lotIds) {
      const store = await InventoryStore.open(cx.runtime, cx.ctx)
      return (await store.lots([...new Set(lotIds)])).map((lot) => ({
        lotId: lot.id,
        itemId: lot.item_id,
        expiresOn: lot.expires_on,
      }))
    },
  }

  const handlers: Record<string, EventHandler> = {
    'document.posted': async (cx, event) => {
      const documents = optionalDep(cx.runtime, documentsApi)
      const documentId = String(event.payload.documentId)
      const type = String(event.payload.type)
      if (documents === undefined || (type !== 'invoice' && type !== 'bill')) {
        cx.unchanged('not an invoice or bill')
        return
      }
      const document = await documents.get(cx.ctx, documentId)
      const store = await InventoryStore.open(cx.runtime, cx.ctx)
      const itemIds = [
        ...new Set(
          document.lines.flatMap((entry) => (entry.itemId === null ? [] : [entry.itemId])),
        ),
      ]
      const rows = await store.items(itemIds)
      const tracked = new Set(rows.map((row) => row.item_id))
      const lines = document.lines.filter(
        (entry) => entry.itemId !== null && tracked.has(entry.itemId),
      )
      if (lines.length === 0) {
        cx.unchanged('no tracked items')
        return
      }
      const locationId = await setting(cx.runtime, cx.ctx, 'inventory.default_location_id')
      if (locationId === null) {
        throw invalidInput(
          `Document ${documentId} moves tracked stock but no location is set for documents.`,
          { setting: 'inventory.default_location_id' },
          'Set inventory.default_location_id to the location invoices and bills move stock from and to.',
        )
      }
      const invoice = type === 'invoice'
      const policy = invoice ? await documentShortfall(cx.runtime, cx.ctx) : 'reject'
      const trackingOf = new Map(rows.map((row) => [row.item_id, row.tracking]))
      if (!invoice) {
        for (const entry of lines) {
          const tracking = trackingOf.get(entry.itemId ?? '')
          if (tracking === undefined || tracking === 'none' || entry.lot !== null) continue
          throw new ErpError({
            code: LOT_REQUIRED,
            message: `Line ${document.lines.indexOf(entry) + 1} of bill ${documentId} is item ${entry.itemId}, which is tracked by lot, and the line has no lot.`,
            fix:
              tracking === 'lot_expiry'
                ? 'Add the lot code (lot) and the expiry date (expiresOn) to the bill line.'
                : 'Add the lot code (lot) to the bill line.',
            details: { documentId, itemId: entry.itemId, line: document.lines.indexOf(entry) },
          })
        }
      }
      await applyMove(cx, {
        kind: invoice ? 'issue' : 'receipt',
        locationId,
        toLocationId: null,
        occurredOn: document.occurredOn,
        reference: document.number === null ? null : `${document.series}-${document.number}`,
        source: { type: 'document', id: document.id },
        reversesMoveId: null,
        idempotencyKey: `document:${document.id}:stock`,
        request: { op: 'document', documentId: document.id },
        intents: lines.map((entry, index): Intent => {
          const itemId = entry.itemId ?? ''
          const quantity = toMicro(entry.quantity, `lines[${index}].quantity`)
          return invoice
            ? { op: 'out', itemId, locationId, quantity, shortfall: policy }
            : {
                op: 'in',
                itemId,
                locationId,
                quantity,
                value: entry.amount.amount,
                ...(entry.lot === null
                  ? {}
                  : { lot: { code: entry.lot, expiresOn: entry.expiresOn } }),
              }
        }),
        counterAccount: () => account(cx, invoice ? 'cogs' : 'purchases'),
        inventoryAccount: () => account(cx, 'inventory'),
        shortfallAccounts: shortfallAccountsOf(cx, account),
        memo: `${invoice ? 'Cost of stock sold on' : 'Stock received on'} ${document.series}-${document.number ?? document.id}`,
      })
    },
    'document.voided': async (cx, event) => {
      const documentId = String(event.payload.documentId)
      const store = await InventoryStore.open(cx.runtime, cx.ctx)
      const moves = (await store.movesBySource('document', documentId)).filter(
        (move) => move.kind !== 'reversal',
      )
      if (moves.length === 0) {
        cx.unchanged('no stock moved by the document')
        return
      }
      const { ledger } = useDeps(cx.runtime, inventoryDeps)
      const reversalJournalId = event.payload.reversalJournalId
      const occurredOn =
        typeof reversalJournalId === 'string'
          ? (await ledger.getJournal(cx.ctx, reversalJournalId)).occurredOn
          : today(cx)
      for (const move of moves) {
        await reverseMove(cx, account, {
          moveId: move.id,
          occurredOn,
          reason: `Document voided: ${String(event.payload.reason ?? '')}`.trim(),
          idempotencyKey: `inventory-reversal:${move.id}`,
          source: { type: 'document', id: documentId },
        })
      }
    },
  }

  const writeOff = defineCommand({
    name: 'inventory.shortfall.write_off',
    permission: 'inventory.write_off',
    description:
      'Give up on a shortfall: its open estimate moves from the stock shortfall clearing account to the stock shortage account, and it can no longer be settled. Writing off twice changes nothing.',
    input: s.object({
      shortfallId: s.id(),
      reason: s.string({ min: 1, max: 255 }),
      occurredOn: s.date().optional(),
    }),
    async handler(cx, input): Promise<Shortfall> {
      const { ledger } = useDeps(cx.runtime, inventoryDeps)
      const store = await InventoryStore.open(cx.runtime, cx.ctx)
      const found = await store.shortfall(input.shortfallId)
      const occurredOn = input.occurredOn ?? today(cx)
      await ledger.lockPeriod(cx.ctx, occurredOn)
      const item = await store.item(found.item_id, true)
      if (item === undefined) throw notTrackedItem(found.item_id)
      const row = await store.shortfall(input.shortfallId, true)
      if (row.status === 'written_off') {
        cx.unchanged('already written off')
        return rowToShortfall(row, item.currency, await store.settlementsOfShortfalls([row.id]))
      }
      if (row.status !== 'open') {
        throw new ErpError({
          code: SHORTFALL_NOT_OPEN,
          message: `Shortfall ${row.id} is ${row.status}, so it cannot be written off.`,
          fix: 'Only a shortfall that is still open can be written off. List open shortfalls with inventory.shortfall.list.',
          details: { shortfallId: row.id, status: row.status },
        })
      }
      const value = toBigIntValue(row.open_value_minor)
      let journalId: string | null = null
      if (value > 0n) {
        const amount = Money.of(value, item.currency)
        const posted = await ledger.post(cx.ctx, {
          occurredOn,
          currency: item.currency,
          lines: [
            { accountId: await account(cx, 'clearing'), amount },
            { accountId: await account(cx, 'shortage'), amount: amount.negate() },
          ],
          series: 'STK',
          source: { type: 'inventory_shortfall', id: row.id },
          idempotencyKey: `inventory-shortfall-write-off:${row.id}`,
          memo: `Stock shortfall written off: ${input.reason}`,
        })
        journalId = posted.journal.id
      }
      const patch = {
        status: 'written_off',
        open_value_minor: 0n,
        write_off_reason: input.reason,
        write_off_journal_id: journalId,
      } as const
      await store.updateShortfall(row.id, patch)
      cx.audit({
        action: 'inventory.shortfall.written_off',
        entityType: 'inventory_shortfall',
        entityId: row.id,
        changes: {
          status: { from: 'open', to: 'written_off' },
          open_value_minor: { from: value.toString(), to: '0' },
          reason: { from: null, to: input.reason },
          journal_id: { from: null, to: journalId },
        },
      })
      cx.emit({
        type: 'inventory.shortfall.written_off',
        payload: {
          shortfallId: row.id,
          itemId: row.item_id,
          locationId: row.location_id,
          quantity: fromMicro(toBigIntValue(row.quantity_micro)),
          value: value.toString(),
          currency: item.currency,
          journalId,
        },
        aggregateType: 'inventory_shortfall',
        aggregateId: row.id,
      })
      return rowToShortfall(
        { ...row, ...patch },
        item.currency,
        await store.settlementsOfShortfalls([row.id]),
      )
    },
  })

  const verify = defineQuery({
    name: 'inventory.verify',
    permission: 'inventory.read',
    description:
      'Recompute every item’s quantity and value from its move lines, check location balances add up, and reconcile stock value to the inventory account.',
    input: s.object({}),
    async handler(cx): Promise<InventoryVerifyResult> {
      const store = await InventoryStore.open(cx.runtime, cx.ctx)
      const items = await store.items()
      const balances = await store.balances()
      const lines = await store.allLines()
      const issues: InventoryIssue[] = []
      const sum = new Map<string, { quantity: bigint; value: bigint }>()
      const atLocation = new Map<string, bigint>()
      for (const entry of lines) {
        const totals = sum.get(entry.item_id) ?? { quantity: 0n, value: 0n }
        totals.quantity += toBigIntValue(entry.quantity_micro)
        totals.value += toBigIntValue(entry.value_minor)
        sum.set(entry.item_id, totals)
        const key = `${entry.item_id}\u0000${entry.location_id}`
        atLocation.set(key, (atLocation.get(key) ?? 0n) + toBigIntValue(entry.quantity_micro))
      }
      const valueByCurrency = new Map<string, bigint>()
      for (const row of items) {
        const quantity = toBigIntValue(row.quantity_micro)
        const value = toBigIntValue(row.value_minor)
        const totals = sum.get(row.item_id) ?? { quantity: 0n, value: 0n }
        valueByCurrency.set(row.currency, (valueByCurrency.get(row.currency) ?? 0n) + value)
        if (totals.quantity !== quantity) {
          issues.push({
            kind: 'quantity_mismatch',
            entityId: row.item_id,
            message: `Item ${row.item_id} holds ${fromMicro(quantity)}; its moves add up to ${fromMicro(totals.quantity)}.`,
          })
        }
        if (totals.value !== value) {
          issues.push({
            kind: 'value_mismatch',
            entityId: row.item_id,
            message: `Item ${row.item_id} is valued at ${value}; its moves add up to ${totals.value}.`,
          })
        }
        if (quantity === 0n && value !== 0n) {
          issues.push({
            kind: 'value_without_stock',
            entityId: row.item_id,
            message: `Item ${row.item_id} has no stock but is valued at ${value}.`,
          })
        }
        const located = balances
          .filter((balance) => balance.item_id === row.item_id)
          .reduce((total, balance) => total + toBigIntValue(balance.quantity_micro), 0n)
        if (located !== quantity) {
          issues.push({
            kind: 'location_mismatch',
            entityId: row.item_id,
            message: `Item ${row.item_id} holds ${fromMicro(quantity)} in total but ${fromMicro(located)} across locations.`,
          })
        }
      }
      for (const balance of balances) {
        const key = `${balance.item_id}\u0000${balance.location_id}`
        if ((atLocation.get(key) ?? 0n) !== toBigIntValue(balance.quantity_micro)) {
          issues.push({
            kind: 'location_mismatch',
            entityId: balance.item_id,
            message: `Item ${balance.item_id} at location ${balance.location_id} holds ${fromMicro(toBigIntValue(balance.quantity_micro))}; its moves there add up to ${fromMicro(atLocation.get(key) ?? 0n)}.`,
          })
        }
      }
      const lotBalances = await store.lotBalances()
      const lotQuantity = new Map<string, bigint>()
      const lotValue = new Map<string, bigint>()
      const atLot = new Map<string, bigint>()
      for (const balance of lotBalances) {
        const where = `${balance.item_id}\u0000${balance.location_id}`
        lotQuantity.set(
          where,
          (lotQuantity.get(where) ?? 0n) + toBigIntValue(balance.quantity_micro),
        )
        lotValue.set(
          balance.item_id,
          (lotValue.get(balance.item_id) ?? 0n) + toBigIntValue(balance.value_minor),
        )
        atLot.set(
          `${balance.lot_id}\u0000${balance.location_id}`,
          toBigIntValue(balance.quantity_micro),
        )
      }
      const movedLot = new Map<string, bigint>()
      for (const entry of lines) {
        if (entry.lot_id === null) continue
        const key = `${entry.lot_id}\u0000${entry.location_id}`
        movedLot.set(key, (movedLot.get(key) ?? 0n) + toBigIntValue(entry.quantity_micro))
      }
      for (const key of new Set([...atLot.keys(), ...movedLot.keys()])) {
        if ((atLot.get(key) ?? 0n) !== (movedLot.get(key) ?? 0n)) {
          const [lotId = '', locationId = ''] = key.split('\u0000')
          issues.push({
            kind: 'lot_mismatch',
            entityId: lotId,
            message: `Lot ${lotId} at location ${locationId} holds ${fromMicro(atLot.get(key) ?? 0n)}; its moves there add up to ${fromMicro(movedLot.get(key) ?? 0n)}.`,
          })
        }
      }
      const fifo = (await costingOf(cx.runtime, cx.ctx)) === 'fifo'
      for (const balance of lotBalances) {
        const quantity = toBigIntValue(balance.quantity_micro)
        const value = toBigIntValue(balance.value_minor)
        if (value < 0n) {
          issues.push({
            kind: 'lot_value_negative',
            entityId: balance.lot_id,
            message: `Lot ${balance.lot_id} at location ${balance.location_id} is valued at ${value}; a lot is never worth less than nothing.`,
          })
        }
        if (quantity === 0n && value !== 0n) {
          issues.push({
            kind: 'lot_value_without_stock',
            entityId: balance.lot_id,
            message: `Lot ${balance.lot_id} at location ${balance.location_id} has no stock but is valued at ${value}.`,
          })
        }
      }
      for (const row of items.filter((entry) => fifo || entry.tracking !== 'none')) {
        for (const balance of balances.filter((entry) => entry.item_id === row.item_id)) {
          const lotted = lotQuantity.get(`${row.item_id}\u0000${balance.location_id}`) ?? 0n
          if (lotted !== toBigIntValue(balance.quantity_micro)) {
            issues.push({
              kind: 'lot_mismatch',
              entityId: row.item_id,
              message: `Item ${row.item_id} holds ${fromMicro(toBigIntValue(balance.quantity_micro))} at location ${balance.location_id} but its lots add up to ${fromMicro(lotted)}.`,
            })
          }
        }
        if ((lotValue.get(row.item_id) ?? 0n) !== toBigIntValue(row.value_minor)) {
          issues.push({
            kind: 'lot_mismatch',
            entityId: row.item_id,
            message: `Item ${row.item_id} is valued at ${toBigIntValue(row.value_minor)} but its lots add up to ${lotValue.get(row.item_id) ?? 0n}.`,
          })
        }
      }
      const accountId =
        (await setting(cx.runtime, cx.ctx, SETTING_KEYS.inventory)) ??
        options.accounts?.inventoryAccountId
      if (accountId !== undefined) {
        const { ledger } = useDeps(cx.runtime, inventoryDeps)
        const latest = await store.latestMoveDate()
        const asOf = latest !== null && latest > today(cx) ? latest : today(cx)
        for (const [currency, value] of valueByCurrency) {
          const balance = BigInt(
            (await ledger.balanceAsOf(cx.ctx, accountId, asOf, currency)).amount,
          )
          if (balance !== value) {
            issues.push({
              kind: 'ledger_mismatch',
              entityId: accountId,
              message: `Stock is valued at ${Money.of(value, currency).amount} ${currency}; the inventory account holds ${balance}. Only stock moves should post to it.`,
            })
          }
        }
      }
      const clearingId =
        (await setting(cx.runtime, cx.ctx, SETTING_KEYS.clearing)) ??
        options.accounts?.shortfallClearingAccountId
      if (clearingId !== undefined) {
        const { ledger } = useDeps(cx.runtime, inventoryDeps)
        const latest = await store.latestMoveDate()
        const asOf = latest !== null && latest > today(cx) ? latest : today(cx)
        const owed = new Map<string, bigint>()
        const currencyOf = new Map(items.map((row) => [row.item_id, row.currency]))
        for (const shortfall of await store.shortfalls({ status: 'open' })) {
          const currency = currencyOf.get(shortfall.item_id)
          if (currency === undefined) continue
          owed.set(currency, (owed.get(currency) ?? 0n) + toBigIntValue(shortfall.open_value_minor))
        }
        for (const currency of new Set([...owed.keys(), ...valueByCurrency.keys()])) {
          // A liability reads as a credit, so the open estimates are the clearing balance with its sign flipped.
          const balance = BigInt(
            (await ledger.balanceAsOf(cx.ctx, clearingId, asOf, currency)).amount,
          )
          if (-balance !== (owed.get(currency) ?? 0n)) {
            issues.push({
              kind: 'shortfall_mismatch',
              entityId: clearingId,
              message: `Open shortfalls are estimated at ${owed.get(currency) ?? 0n} ${currency}; the stock shortfall clearing account holds ${-balance}. Only stock moves should post to it.`,
            })
          }
        }
      }
      return {
        valid: issues.length === 0,
        itemsChecked: items.length,
        movesChecked: await store.moveCount(),
        issues,
      }
    },
  })

  return { receive, issue, transfer, count, reverse, writeOff, verify, internal, handlers }
}

function notTrackedItem(itemId: string): ErpError {
  return invalidInput(
    `Item ${itemId} is not tracked in inventory.`,
    { itemId },
    'Track the item with inventory.item.track before moving its stock.',
  )
}

async function checkCurrencies(
  cx: CommandContext,
  lines: readonly { itemId: string; currency: string }[],
) {
  const store = await InventoryStore.open(cx.runtime, cx.ctx)
  const rows = new Map(
    (await store.items([...new Set(lines.map((entry) => entry.itemId))])).map((row) => [
      row.item_id,
      row,
    ]),
  )
  for (const [index, entry] of lines.entries()) {
    const row = rows.get(entry.itemId)
    if (row !== undefined && row.currency !== entry.currency) {
      throw invalidInput(
        `Item ${entry.itemId} is kept in ${row.currency}; line ${index} costs it in ${entry.currency}.`,
        { path: `lines[${index}].unitCost` },
      )
    }
  }
}

async function reverseMove(
  cx: CommandContext,
  account: (cx: CommandContext, role: AccountRole) => Promise<string>,
  input: {
    moveId: string
    occurredOn: string
    reason: string
    idempotencyKey: string
    source?: { type: string; id: string }
  },
): Promise<Move> {
  const store = await InventoryStore.open(cx.runtime, cx.ctx)
  const move = await store.move(input.moveId)
  if (move.kind === 'reversal') {
    throw invalidInput(
      `Move ${move.id} is itself a reversal.`,
      { moveId: move.id },
      'Make a new move instead of reversing a reversal.',
    )
  }
  const existing = await store.reversalOf(move.id)
  if (existing !== undefined && existing.idempotency_key !== input.idempotencyKey) {
    throw new ErpError({
      code: knownErrorCodes.CONFLICT,
      message: `Move ${move.id} was already reversed by move ${existing.id}.`,
      fix: 'A move is reversed once; look up the existing reversal.',
      details: { moveId: move.id, reversalId: existing.id },
    })
  }
  const lines = await store.lines([move.id])
  return applyMove(cx, {
    kind: 'reversal',
    locationId: move.location_id,
    toLocationId: move.to_location_id,
    occurredOn: input.occurredOn,
    reference: input.reason,
    source: input.source ?? sourceOf(move),
    reversesMoveId: move.id,
    idempotencyKey: input.idempotencyKey,
    request: { op: 'reverse', moveId: move.id, occurredOn: input.occurredOn, reason: input.reason },
    intents: reversalIntents(move, lines),
    counterAccount: async () => move.counter_account_id ?? account(cx, 'adjustment'),
    inventoryAccount: () => account(cx, 'inventory'),
    shortfallAccounts: shortfallAccountsOf(cx, account),
    memo: `Reversal of stock move ${move.id}: ${input.reason}`,
  })
}

function sourceOf(move: MoveRow): { type: string; id: string } | null {
  return move.source_type === null || move.source_id === null
    ? null
    : { type: move.source_type, id: move.source_id }
}

// ---- queries ----------------------------------------------------------------

export const listLocations = defineQuery({
  name: 'inventory.location.list',
  permission: 'inventory.read',
  description: 'Every stock location, by code.',
  input: s.object({}),
  async handler(cx): Promise<Location[]> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    return (await store.locations()).map(rowToLocation)
  },
})

export const listStockItems = defineQuery({
  name: 'inventory.item.list',
  permission: 'inventory.read',
  description:
    'Tracked items with quantity on hand across all locations, value and moving-average cost.',
  input: s.object({ itemIds: s.array(s.id(), { max: 1000 }).optional() }),
  async handler(cx, input): Promise<StockItem[]> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    return (await store.items(input.itemIds)).map(rowToStockItem)
  },
})

export const stockLevels = defineQuery({
  name: 'inventory.stock.levels',
  permission: 'inventory.read',
  description: 'Quantity on hand per item and location, optionally for one item or one location.',
  input: s.object({ itemId: s.id().optional(), locationId: s.id().optional() }),
  async handler(cx, input): Promise<StockLevel[]> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    return (
      await store.balances({
        ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        ...(input.locationId === undefined ? {} : { locationId: input.locationId }),
      })
    ).map((row) => ({
      itemId: row.item_id,
      locationId: row.location_id,
      quantity: fromMicro(toBigIntValue(row.quantity_micro)),
    }))
  },
})

export const listMoves = defineQuery({
  name: 'inventory.move.list',
  permission: 'inventory.read',
  description: 'Stock moves newest first, with their lines; filter by item, location or source.',
  input: s.object({
    itemId: s.id().optional(),
    locationId: s.id().optional(),
    sourceType: s.string({ min: 1, max: 64 }).optional(),
    sourceId: s.id().optional(),
    limit: s.integer({ min: 1, max: 500 }).optional(),
    offset: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<Move[]> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    const rows = await store.moves({
      ...input,
      limit: input.limit ?? 50,
      offset: input.offset ?? 0,
    })
    const lines = await store.lines(rows.map((row) => row.id))
    return rows.map((row) =>
      rowToMove(
        row,
        lines.filter((entry) => entry.move_id === row.id),
      ),
    )
  },
})

export const getMove = defineQuery({
  name: 'inventory.move.get',
  permission: 'inventory.read',
  description: 'One stock move with its lines.',
  input: s.object({ moveId: s.id() }),
  async handler(cx, input): Promise<Move> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    const row = await store.move(input.moveId)
    return rowToMove(row, await store.lines([row.id]))
  },
})

function lotStockOf(
  balance: {
    item_id: string
    location_id: string
    lot_id: string
    quantity_micro: bigint
    value_minor: bigint
  },
  lot: LotRow,
  currency: string,
  today: string,
): LotStock {
  return {
    itemId: balance.item_id,
    lotId: lot.id,
    code: lot.code,
    expiresOn: lot.expires_on,
    receivedOn: lot.received_on,
    locationId: balance.location_id,
    quantity: fromMicro(toBigIntValue(balance.quantity_micro)),
    value: Money.of(toBigIntValue(balance.value_minor), currency),
    expired: lot.expires_on !== null && lot.expires_on < today,
  }
}

async function lotStock(
  cx: { runtime: ModuleRuntime; ctx: Ctx },
  filter: { itemId?: string; locationId?: string; lotId?: string; includeEmpty: boolean },
): Promise<LotStock[]> {
  const store = await InventoryStore.open(cx.runtime, cx.ctx)
  const balances = (
    await store.lotBalances({
      ...(filter.itemId === undefined ? {} : { itemId: filter.itemId }),
      ...(filter.locationId === undefined ? {} : { locationId: filter.locationId }),
      ...(filter.lotId === undefined ? {} : { lotId: filter.lotId }),
    })
  ).filter((row) => filter.includeEmpty || toBigIntValue(row.quantity_micro) > 0n)
  const lots = new Map(
    (await store.lots([...new Set(balances.map((row) => row.lot_id))])).map((lot) => [lot.id, lot]),
  )
  const currencies = new Map(
    (await store.items([...new Set(balances.map((row) => row.item_id))])).map((row) => [
      row.item_id,
      row.currency,
    ]),
  )
  const stock: LotStock[] = []
  for (const row of balances) {
    const lot = lots.get(row.lot_id)
    const currency = currencies.get(row.item_id)
    if (lot !== undefined && currency !== undefined && !toBoolValue(lot.system)) {
      stock.push(lotStockOf(row, lot, currency, today(cx)))
    }
  }
  return stock
}

export const stockByLot = defineQuery({
  name: 'inventory.stock.by_lot',
  permission: 'inventory.read',
  description:
    'Quantity on hand per lot and location, with expiry and each lot’s share of the item’s value. Lots with nothing left are left out unless includeEmpty is true.',
  input: s.object({
    itemId: s.id().optional(),
    locationId: s.id().optional(),
    lotId: s.id().optional(),
    includeEmpty: s.boolean().optional(),
  }),
  async handler(cx, input): Promise<LotStock[]> {
    return lotStock(cx, { ...input, includeEmpty: input.includeEmpty === true })
  },
})

export const expiringWithin = defineQuery({
  name: 'inventory.stock.expiring',
  permission: 'inventory.read',
  description:
    'Lots with stock that expire within the given number of days from today, earliest first, including lots that have already expired (marked expired). Optionally for one location.',
  input: s.object({
    days: s.integer({ min: 0, max: 3650 }),
    locationId: s.id().optional(),
  }),
  async handler(cx, input): Promise<LotStock[]> {
    const limit = new Date(`${today(cx)}T00:00:00Z`)
    limit.setUTCDate(limit.getUTCDate() + input.days)
    const until = limit.toISOString().slice(0, 10)
    const stock = await lotStock(cx, {
      ...(input.locationId === undefined ? {} : { locationId: input.locationId }),
      includeEmpty: false,
    })
    return stock
      .filter((entry) => entry.expiresOn !== null && entry.expiresOn <= until)
      .sort(
        (a, b) =>
          (a.expiresOn ?? '').localeCompare(b.expiresOn ?? '') ||
          a.code.localeCompare(b.code) ||
          a.locationId.localeCompare(b.locationId),
      )
  },
})

export const listShortfalls = defineQuery({
  name: 'inventory.shortfall.list',
  permission: 'inventory.read',
  description:
    'Stock sold past what the books held, oldest first; filter by item, location, status or the move that made it.',
  input: s.object({
    itemId: s.id().optional(),
    locationId: s.id().optional(),
    status: s.enum(['open', 'settled', 'written_off', 'reversed'] as const).optional(),
    moveId: s.id().optional(),
  }),
  async handler(cx, input): Promise<Shortfall[]> {
    const store = await InventoryStore.open(cx.runtime, cx.ctx)
    const rows = await store.shortfalls({
      ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
      ...(input.locationId === undefined ? {} : { locationId: input.locationId }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.moveId === undefined ? {} : { moveId: input.moveId }),
    })
    const currencies = new Map(
      (await store.items([...new Set(rows.map((row) => row.item_id))])).map((row) => [
        row.item_id,
        row.currency,
      ]),
    )
    const settlements = await store.settlementsOfShortfalls(rows.map((row) => row.id))
    return rows.map((row) => rowToShortfall(row, currencies.get(row.item_id) ?? 'XXX', settlements))
  },
})

export const inventoryQueries = [
  listShortfalls,
  listLocations,
  listStockItems,
  stockLevels,
  stockByLot,
  expiringWithin,
  listMoves,
  getMove,
]

/** The inventory module's public operations by name, with their input and result types, for typed clients. */
export type InventoryOperations = PublicOperations<
  | typeof createLocation
  | typeof trackItem
  | typeof setTracking
  | ReturnType<typeof inventoryOperations>['receive']
  | ReturnType<typeof inventoryOperations>['issue']
  | ReturnType<typeof inventoryOperations>['transfer']
  | ReturnType<typeof inventoryOperations>['count']
  | ReturnType<typeof inventoryOperations>['reverse']
  | ReturnType<typeof inventoryOperations>['writeOff']
  | ReturnType<typeof inventoryOperations>['verify']
  | (typeof inventoryQueries)[number]
>
