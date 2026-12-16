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
import { settingsApi } from '@pimacore/settings'
import { toBigIntValue } from '@pimacore/storage'
import { applyMove, type Entered, type Intent, reversalIntents } from './engine'
import { fromMicro, toMicro } from './quantity'
import {
  InventoryStore,
  type ItemRow,
  type MoveRow,
  rowToLocation,
  rowToMove,
  rowToStockItem,
} from './store'
import type {
  InventoryIssue,
  InventoryModuleOptions,
  InventoryVerifyResult,
  Location,
  Move,
  StockItem,
  StockLevel,
} from './types'

export const inventoryDeps = { ledger: ledgerApi, catalog: catalogApi } as const

type AccountRole = 'inventory' | 'cogs' | 'adjustment' | 'purchases'

const SETTING_KEYS: Record<AccountRole, string> = {
  inventory: 'inventory.asset_account_id',
  cogs: 'inventory.cogs_account_id',
  adjustment: 'inventory.adjustment_account_id',
  purchases: 'inventory.purchases_account_id',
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
  }
  return async (cx: CommandContext, role: AccountRole): Promise<string> => {
    const id = (await setting(cx.runtime, cx.ctx, SETTING_KEYS[role])) ?? fallback[role]
    if (id === undefined) {
      throw invalidInput(
        `Stock moves need the ${role} account.`,
        { setting: SETTING_KEYS[role] },
        `Set ${SETTING_KEYS[role]} in settings, pass the account on the move, or configure inventory({ accounts }).`,
      )
    }
    return id
  }
}

const today = (cx: { runtime: ModuleRuntime }) => cx.runtime.clock.now().toISOString().slice(0, 10)
const optionalText = (value: string | undefined) =>
  value === undefined || value.trim().length === 0 ? null : value.trim()

const unitName = s.string({ min: 1, max: 32 }).optional()
const quantityLine = s.object({
  itemId: s.id(),
  quantity: s.decimal({ positive: true }),
  unit: unitName,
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

/** The units a module's lines were entered in, so the catalog can refuse to remove one that is used. */
export const itemUnitUsage = provide(itemUnitUsageApi, (runtime) => ({
  isUsed: async (ctx: Ctx, itemId: string, unit: string) =>
    (await InventoryStore.open(runtime, ctx)).unitUsed(itemId, unit),
}))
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
      created_at: now,
      updated_at: now,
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
        intents.push({
          op: 'in',
          itemId: entry.itemId,
          locationId: input.locationId,
          quantity: micro,
          // The cost is per the unit the line was entered in, so the value is exact.
          value: entry.unitCost.timesDecimal(entry.quantity, 'half-up').amount,
          ...(entered === undefined ? {} : { entered }),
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
        memo: `Stock received${optionalText(input.reference) === null ? '' : `: ${input.reference}`}`,
      })
    },
  })

  const issue = defineCommand({
    name: 'inventory.stock.issue',
    permission: 'inventory.write',
    description:
      'Take stock out of a location at its moving-average cost. Debits debitAccountId, or cost of goods sold, and credits inventory. Idempotent on idempotencyKey.',
    input: s.object({
      locationId: s.id(),
      lines: s.array(quantityLine, { min: 1, max: 500 }),
      debitAccountId: s.id().optional(),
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
            const { micro, entered } = await baseQuantity(
              cx,
              entry,
              entry.quantity,
              `lines[${index}].quantity`,
            )
            return {
              op: 'out',
              itemId: entry.itemId,
              locationId: input.locationId,
              quantity: micro,
              ...(entered === undefined ? {} : { entered }),
            }
          }),
        ),
        counterAccount: async () => input.debitAccountId ?? account(cx, 'cogs'),
        inventoryAccount: () => account(cx, 'inventory'),
        memo: `Stock issued${optionalText(input.reference) === null ? '' : `: ${input.reference}`}`,
      })
    },
  })

  const transfer = defineCommand({
    name: 'inventory.stock.transfer',
    permission: 'inventory.write',
    description:
      'Move stock between locations. Value is unchanged, so nothing posts to the ledger. Idempotent on idempotencyKey.',
    input: s.object({
      fromLocationId: s.id(),
      toLocationId: s.id(),
      lines: s.array(quantityLine, { min: 1, max: 500 }),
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
            const { micro, entered } = await baseQuantity(
              cx,
              entry,
              entry.quantity,
              `lines[${index}].quantity`,
            )
            return {
              op: 'shift',
              itemId: entry.itemId,
              fromLocationId: input.fromLocationId,
              toLocationId: input.toLocationId,
              quantity: micro,
              ...(entered === undefined ? {} : { entered }),
            }
          }),
        ),
        counterAccount: () => account(cx, 'adjustment'),
        inventoryAccount: () => account(cx, 'inventory'),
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
        }),
        { min: 1, max: 1000 },
      ),
      ...moveBase,
    }),
    async handler(cx, input): Promise<Move> {
      const seen = new Set<string>()
      for (const [index, entry] of input.lines.entries()) {
        if (seen.has(entry.itemId)) {
          throw invalidInput(
            `Item ${entry.itemId} is counted twice.`,
            { path: `lines[${index}].itemId` },
            'Count each item once per location.',
          )
        }
        seen.add(entry.itemId)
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
            return {
              op: 'set',
              itemId: entry.itemId,
              locationId: input.locationId,
              counted: micro,
              unitCost: entry.unitCost ?? null,
              ...(entered === undefined ? {} : { entered }),
            }
          }),
        ),
        counterAccount: () => account(cx, 'adjustment'),
        inventoryAccount: () => account(cx, 'inventory'),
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
      const tracked = new Set((await store.items(itemIds)).map((row) => row.item_id))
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
            ? { op: 'out', itemId, locationId, quantity }
            : { op: 'in', itemId, locationId, quantity, value: entry.amount.amount }
        }),
        counterAccount: () => account(cx, invoice ? 'cogs' : 'purchases'),
        inventoryAccount: () => account(cx, 'inventory'),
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
      return {
        valid: issues.length === 0,
        itemsChecked: items.length,
        movesChecked: await store.moveCount(),
        issues,
      }
    },
  })

  return { receive, issue, transfer, count, reverse, verify, handlers }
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

export const inventoryQueries = [listLocations, listStockItems, stockLevels, listMoves, getMove]

/** The inventory module's public operations by name, with their input and result types, for typed clients. */
export type InventoryOperations = PublicOperations<
  | typeof createLocation
  | typeof trackItem
  | ReturnType<typeof inventoryOperations>['receive']
  | ReturnType<typeof inventoryOperations>['issue']
  | ReturnType<typeof inventoryOperations>['transfer']
  | ReturnType<typeof inventoryOperations>['count']
  | ReturnType<typeof inventoryOperations>['reverse']
  | ReturnType<typeof inventoryOperations>['verify']
  | (typeof inventoryQueries)[number]
>
