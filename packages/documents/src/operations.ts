import { approvalsApi } from '@pimacore/approvals'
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
  SERIES_PATTERN,
  s,
  useDeps,
} from '@pimacore/core'
import { ledgerApi, type RuleLineInput } from '@pimacore/ledger'
import { partiesApi } from '@pimacore/parties'
import {
  isUniqueViolation,
  toBigIntValue,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import {
  AGING_TYPES,
  APPROVAL_ENTITY,
  agingBuckets,
  agingReport,
  assertTransition,
  DEFAULT_AGING_BUCKETS,
  DEFAULT_SERIES,
  DOCUMENT_STATUSES,
  DOCUMENT_TYPES,
  formatDocumentNumber,
  isPostable,
  lineAmountMinor,
  POSTABLE_TYPES,
  paidStatus,
  requestHash,
  roleAmount,
  settlementRole,
  TYPE_ROLES,
  taxMinor,
} from './domain'
import {
  type DocumentFiscalRow,
  type DocumentLineRow,
  type DocumentRow,
  DocumentsStore,
  documentLabel,
  type PostingRuleSetRow,
  rowToRuleSet,
  rowToTaxCode,
} from './store'
import type {
  AgingReport,
  AppliedAllocation,
  DocumentIssue,
  DocumentStatus,
  DocumentSummary,
  DocumentsVerifyResult,
  DocumentType,
  PostingRuleSet,
  RecordFiscalResultInput,
  TaxCode,
} from './types'

/** The command that decides approval requests documents open. */
export const APPROVE_COMMAND = 'documents.document.approve'

const deps = { ledger: ledgerApi, parties: partiesApi, approvals: approvalsApi } as const

const code = () => s.string({ min: 1, max: 32, upperCase: true, pattern: SERIES_PATTERN })

const lineInput = s.object({
  description: s.string({ min: 1, max: 500 }),
  itemId: s.id().nullable().optional(),
  quantity: s.decimal({ positive: true }),
  unitPrice: s.money(),
  taxCode: s.string({ max: 32, upperCase: true }).nullable().optional(),
  accountId: s.id().nullable().optional(),
  lot: s.string({ min: 1, max: 64 }).nullable().optional(),
  expiresOn: s.date().nullable().optional(),
})

const documentFields = {
  partyId: s.id(),
  currency: s.currency(),
  occurredOn: s.date().optional(),
  dueOn: s.date().optional(),
  idempotencyKey: s.string({ min: 1, max: 191 }),
  series: code().optional(),
  lines: s.array(lineInput, { min: 1, max: 1000 }),
  metadata: s.record(s.json()).optional(),
} as const

const createInput = s.object({ type: s.enum(DOCUMENT_TYPES), ...documentFields })
const issueInput = s.object({ type: s.enum(POSTABLE_TYPES).optional(), ...documentFields })

type CreateRequest = typeof createInput extends { parse(value: unknown): infer T } ? T : never

const POSTED: readonly DocumentStatus[] = ['posted', 'partially_paid', 'paid']

function statusOf(row: DocumentRow): DocumentStatus {
  return row.status as DocumentStatus
}

function totalOf(row: DocumentRow): Money {
  return Money.of(toBigIntValue(row.total_minor), row.currency)
}

async function nextNumber(cx: CommandContext, type: string, series: string): Promise<string> {
  return formatDocumentNumber(
    await cx.runtime.sequences.next(cx.ctx, `documents:${type}:${series}`),
  )
}

/** A gapless series numbers postable documents when they post, so unposted drafts leave no gaps. */
function numberedAtPost(cx: CommandContext, type: DocumentType, series: string): boolean {
  return isPostable(type) && cx.runtime.config.gaplessSeries.includes(series)
}

interface ResolvedLine {
  readonly description: string
  readonly itemId: string | null
  readonly quantity: string
  readonly unitPrice: Money
  readonly amountMinor: bigint
  readonly taxMinor: bigint
  readonly taxCode: string | null
  readonly accountId: string | null
  readonly lot: string | null
  readonly expiresOn: string | null
}

/** The rule role a line's own account replaces, per document type. */
const LINE_ACCOUNT_ROLE: Readonly<Partial<Record<DocumentType, string>>> = {
  invoice: 'revenue',
  credit_note: 'revenue',
  bill: 'expense',
  quote: 'revenue',
  order: 'revenue',
}

async function resolveLineAccount(
  cx: CommandContext,
  type: DocumentType,
  currency: string,
  index: number,
  accountId: string | null | undefined,
): Promise<string | null> {
  if (accountId === undefined || accountId === null) return null
  const path = `lines[${index}].accountId`
  if (LINE_ACCOUNT_ROLE[type] === undefined) {
    throw invalidInput(
      `A ${type} line cannot name its own account.`,
      { path, type },
      'Leave accountId out; the posting rule decides where a receipt posts.',
    )
  }
  const { ledger } = useDeps(cx.runtime, deps)
  const account = await ledger.getAccount(cx.ctx, accountId)
  if (!account.postable) {
    throw invalidInput(
      `Line ${index} names account ${account.code}, which does not accept postings.`,
      { path, accountId },
      'Choose a postable account, not a heading.',
    )
  }
  if (account.currency !== null && account.currency !== currency) {
    throw invalidInput(
      `Line ${index} names account ${account.code}, kept in ${account.currency}; the document is ${currency}.`,
      { path, accountId, currency },
      'Choose an account in the document currency, or one that accepts any currency.',
    )
  }
  return account.id
}

async function resolveLines(
  cx: CommandContext,
  store: DocumentsStore,
  type: DocumentType,
  currency: string,
  lines: CreateRequest['lines'],
): Promise<ResolvedLine[]> {
  const out: ResolvedLine[] = []
  for (const [index, line] of lines.entries()) {
    const accountId = await resolveLineAccount(cx, type, currency, index, line.accountId)
    const lot = line.lot === undefined || line.lot === null ? null : line.lot.trim()
    const expiresOn = line.expiresOn ?? null
    if (lot === '' || (lot === null && expiresOn !== null)) {
      throw invalidInput(
        lot === ''
          ? `Line ${index} has an empty lot code.`
          : `Line ${index} has an expiry date but no lot, and an expiry date belongs to a lot.`,
        { path: `lines[${index}].lot` },
        'Give the lot code, or remove the expiry date.',
      )
    }
    if (lot !== null && (type !== 'bill' || line.itemId === undefined || line.itemId === null)) {
      throw invalidInput(
        `Line ${index} names a lot, which only a bill line for a catalog item can do, since a lot is stock being received.`,
        { path: `lines[${index}].lot` },
        'Remove lot and expiresOn, or name the item on a bill line.',
      )
    }
    if (line.unitPrice.currency !== currency) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: `Line ${index} is priced in ${line.unitPrice.currency}, the document is ${currency}.`,
        fix: 'Price every line in the document currency.',
        details: { path: `lines[${index}].unitPrice`, currency },
      })
    }
    let taxCode =
      line.taxCode !== undefined && line.taxCode !== null && line.taxCode !== ''
        ? line.taxCode
        : null
    const itemId = line.itemId ?? null
    if (itemId !== null) {
      const catalog = optionalDep(cx.runtime, catalogApi)
      if (catalog === undefined) {
        throw invalidInput(
          `Line ${index} names item ${itemId}, but the catalog module is not installed.`,
          { path: `lines[${index}].itemId` },
          'Install the catalog module, or leave itemId out.',
        )
      }
      const item = await catalog.get(cx.ctx, itemId)
      if (taxCode === null) taxCode = item.taxCode
    }
    const amountMinor = lineAmountMinor(line.quantity, line.unitPrice)
    const tax =
      taxCode === null
        ? 0n
        : taxMinor(amountMinor, toBigIntValue((await store.taxCode(taxCode)).rate_bps))
    out.push({
      description: line.description,
      itemId,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      amountMinor,
      taxMinor: tax,
      taxCode,
      accountId,
      lot,
      expiresOn,
    })
  }
  return out
}

async function insertLines(
  store: DocumentsStore,
  documentId: string,
  currency: string,
  lines: readonly ResolvedLine[],
  now: Date,
): Promise<void> {
  for (const [index, line] of lines.entries()) {
    const lineRow: Omit<DocumentLineRow, 'tenant_id'> = {
      id: newId(now.getTime()),
      document_id: documentId,
      description: line.description,
      item_id: line.itemId,
      quantity: line.quantity,
      unit_price_minor: line.unitPrice.amount,
      currency,
      amount_minor: line.amountMinor,
      tax_minor: line.taxMinor,
      tax_code: line.taxCode,
      sort_order: BigInt(index),
      account_id: line.accountId,
      lot: line.lot,
      expires_on: line.expiresOn,
    }
    await store.table('document_line').insert(lineRow)
  }
}

/** What identifies a line's content, to tell a real change from the same lines sent again. */
function lineKey(line: {
  description: string
  itemId: string | null
  quantity: string
  unitPriceMinor: bigint
  taxCode: string | null
  accountId: string | null
  lot: string | null
  expiresOn: string | null
}): string {
  return JSON.stringify([
    line.description,
    line.itemId,
    line.quantity,
    line.unitPriceMinor.toString(),
    line.taxCode,
    line.accountId,
    line.lot,
    line.expiresOn,
  ])
}

/**
 * Create a draft, or replay the one an idempotency key already created.
 * `op` separates create from issue, so one key cannot mean both.
 */
async function createRow(
  cx: CommandContext,
  store: DocumentsStore,
  type: DocumentType,
  input: Omit<CreateRequest, 'type'>,
  op: string,
): Promise<{ row: DocumentRow; replayed: boolean }> {
  const now = cx.runtime.clock.now()
  const occurredOn = input.occurredOn ?? now.toISOString().slice(0, 10)
  const dueOn = input.dueOn ?? null
  if (dueOn !== null && dueOn < occurredOn) {
    throw invalidInput(`The document is dated ${occurredOn} but due on ${dueOn}, before it.`, {
      occurredOn,
      dueOn,
      path: 'dueOn',
    })
  }
  const series = input.series ?? DEFAULT_SERIES[type]
  const metadata = input.metadata ?? null
  const hash = requestHash({
    op,
    type,
    partyId: input.partyId,
    currency: input.currency,
    occurredOn,
    dueOn,
    series,
    lines: input.lines.map((line) => ({
      description: line.description,
      itemId: line.itemId ?? null,
      quantity: line.quantity,
      unitPrice: line.unitPrice.amount.toString(),
      unitPriceCurrency: line.unitPrice.currency,
      taxCode: line.taxCode === undefined || line.taxCode === '' ? null : line.taxCode,
      // Only when given, so keys used before lines had accounts still match.
      ...(line.accountId === undefined || line.accountId === null
        ? {}
        : { accountId: line.accountId }),
      // Likewise: only when given.
      ...(line.lot === undefined || line.lot === null
        ? {}
        : { lot: line.lot.trim(), expiresOn: line.expiresOn ?? null }),
    })),
    metadata,
  })
  const prior = await store.priorRequest(input.idempotencyKey)
  if (prior !== undefined) {
    if (prior.request_hash !== hash) {
      throw new ErpError({
        code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
        message: `Idempotency key ${input.idempotencyKey} was already used with a different payload.`,
        fix: 'Reuse the original payload with this key, or choose a new key.',
        details: { key: input.idempotencyKey },
      })
    }
    return { row: await store.document(prior.document_id), replayed: true }
  }

  const { parties } = useDeps(cx.runtime, deps)
  await parties.get(cx.ctx, input.partyId)
  const lines = await resolveLines(cx, store, type, input.currency, input.lines)
  const subtotalMinor = lines.reduce((sum, line) => sum + line.amountMinor, 0n)
  const taxTotal = lines.reduce((sum, line) => sum + line.taxMinor, 0n)
  const number = numberedAtPost(cx, type, series) ? null : await nextNumber(cx, type, series)
  const row: DocumentRow = {
    tenant_id: store.tenantId,
    id: newId(now.getTime()),
    type,
    series,
    number,
    party_id: input.partyId,
    currency: input.currency,
    status: 'draft',
    occurred_on: occurredOn,
    due_on: dueOn,
    subtotal_minor: subtotalMinor,
    tax_minor: taxTotal,
    total_minor: subtotalMinor + taxTotal,
    paid_minor: 0n,
    journal_id: null,
    rule_id: null,
    rule_version: null,
    void_reason: null,
    metadata_json: metadata === null ? null : JSON.stringify(metadata),
    created_at: now.toISOString(),
  }
  await store.table('document').insert(row)
  await insertLines(store, row.id, input.currency, lines, now)
  await store.recordRequest(input.idempotencyKey, hash, row.id, now.toISOString())
  cx.audit({
    action: 'document.created',
    entityType: 'document',
    entityId: row.id,
    changes: {
      type: { from: null, to: type },
      series: { from: null, to: series },
      number: { from: null, to: number },
      party_id: { from: null, to: input.partyId },
      currency: { from: null, to: input.currency },
      status: { from: null, to: 'draft' },
      subtotal_minor: { from: null, to: subtotalMinor.toString() },
      tax_minor: { from: null, to: taxTotal.toString() },
      total_minor: { from: null, to: row.total_minor.toString() },
    },
  })
  cx.emit({
    type: 'document.created',
    payload: {
      documentId: row.id,
      type,
      series,
      number,
      partyId: input.partyId,
      currency: input.currency,
      total: row.total_minor.toString(),
    },
    aggregateType: 'document',
    aggregateId: row.id,
  })
  return { row, replayed: false }
}

/** Submit a locked draft for approval. Below the rule threshold it is approved at once. */
async function submitRow(
  cx: CommandContext,
  store: DocumentsStore,
  row: DocumentRow,
): Promise<DocumentRow> {
  assertTransition(row.id, statusOf(row), 'pending_approval', 'submitted for approval')
  const { approvals } = useDeps(cx.runtime, deps)
  const request = await approvals.open(cx.ctx, {
    entityType: APPROVAL_ENTITY,
    entityId: row.id,
    amount: totalOf(row),
    decideVia: APPROVE_COMMAND,
  })
  const status: DocumentStatus = request.status === 'approved' ? 'approved' : 'pending_approval'
  const next = await store.transition(row, { status })
  cx.audit({
    action: 'document.submitted',
    entityType: 'document',
    entityId: row.id,
    changes: {
      status: { from: row.status, to: status },
      approval_request_id: { from: null, to: request.id },
    },
  })
  cx.emit({
    type: status === 'approved' ? 'document.approved' : 'document.submitted',
    payload: { documentId: row.id, approvalRequestId: request.id, status },
    aggregateType: 'document',
    aggregateId: row.id,
  })
  return next
}

function approvalRequired(row: DocumentRow, reason: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.APPROVAL_REQUIRED,
    message: `Document ${documentLabel(row)} ${reason} and cannot be posted until it is approved.`,
    fix: 'Submit it with documents.document.submit, have a different user approve it with documents.document.approve, then post.',
    details: { documentId: row.id, status: row.status },
  })
}

/**
 * Post a draft or approved document. Locks the period, then the document,
 * then (inside the ledger) the accounts: the cross-module lock order.
 */
async function postRow(
  cx: CommandContext,
  store: DocumentsStore,
  documentId: string,
): Promise<DocumentRow> {
  const { ledger, approvals } = useDeps(cx.runtime, deps)
  const seen = await store.document(documentId)
  const type = seen.type as DocumentType
  if (!isPostable(type)) {
    throw invalidInput(
      `A ${type} document does not post to the ledger.`,
      { documentId, type },
      'Only invoices, bills, credit notes and receipts post.',
    )
  }
  await ledger.lockPeriod(cx.ctx, seen.occurred_on)
  const row = await store.document(documentId, true)
  if (row.status === 'pending_approval') throw approvalRequired(row, 'is pending approval')
  assertTransition(row.id, statusOf(row), 'posted', 'posted')
  const total = totalOf(row)
  if (row.status === 'draft' && (await approvals.isRequired(cx.ctx, APPROVAL_ENTITY, total))) {
    throw approvalRequired(row, `totals ${total.toString()}, which the approval rule covers,`)
  }

  const number = row.number ?? (await nextNumber(cx, type, row.series))
  const { set, legs } = await store.ruleFor(row)
  const totals = {
    subtotal: Money.of(toBigIntValue(row.subtotal_minor), row.currency),
    tax: Money.of(toBigIntValue(row.tax_minor), row.currency),
    total,
  }
  // Lines with their own account take their amount out of the role they replace.
  const ownAccounts = new Map<string, bigint>()
  for (const line of await store.lines(row.id)) {
    const accountId = toNullableString(line.account_id)
    if (accountId === null) continue
    ownAccounts.set(
      accountId,
      (ownAccounts.get(accountId) ?? 0n) + toBigIntValue(line.amount_minor),
    )
  }
  const splitRole = LINE_ACCOUNT_ROLE[type]
  if (ownAccounts.size > 0 && !legs.some((leg) => leg.role === splitRole)) {
    throw invalidInput(
      `Document ${documentLabel(row)} has lines with their own account, but its posting rule has no ${splitRole} leg to take the direction from.`,
      { documentId: row.id, role: splitRole },
      `Add a ${splitRole} leg to the ${type} posting rule.`,
    )
  }
  const ruleLines: RuleLineInput[] = []
  for (const leg of legs) {
    const direction = leg.direction as RuleLineInput['direction']
    let amount = roleAmount(type, leg.role, totals)
    if (leg.role === splitRole) {
      for (const [accountId, minor] of ownAccounts) {
        if (minor === 0n) continue
        ruleLines.push({ accountId, direction, amount: Money.of(minor, row.currency) })
        amount = amount.minus(Money.of(minor, row.currency))
      }
    }
    if (amount.isZero()) continue
    ruleLines.push({ accountId: leg.account_id, direction, amount })
  }
  if (ruleLines.length === 0) {
    throw invalidInput(
      `Document ${documentLabel(row)} produces no journal lines; its total is zero.`,
      {
        documentId: row.id,
      },
    )
  }
  const version = Number(toBigIntValue(set.version))
  const result = await ledger.post(cx.ctx, {
    occurredOn: row.occurred_on,
    currency: row.currency,
    rule: { id: set.id, version, lines: ruleLines },
    source: { type: 'document', id: row.id },
    idempotencyKey: `document:${row.id}:post`,
    memo: `${type} ${row.series}-${number}`,
  })
  const next = await store.transition(row, {
    status: 'posted',
    number,
    journal_id: result.journal.id,
    rule_id: set.id,
    rule_version: set.version,
  })
  cx.audit({
    action: 'document.posted',
    entityType: 'document',
    entityId: row.id,
    changes: {
      status: { from: row.status, to: 'posted' },
      ...(row.number === null ? { number: { from: null, to: number } } : {}),
      journal_id: { from: null, to: result.journal.id },
      rule_id: { from: null, to: set.id },
      rule_version: { from: null, to: version },
    },
  })
  cx.emit({
    type: 'document.posted',
    payload: {
      documentId: row.id,
      type,
      series: row.series,
      number,
      journalId: result.journal.id,
      currency: row.currency,
      total: total.amount.toString(),
    },
    aggregateType: 'document',
    aggregateId: row.id,
  })
  return next
}

export const createTaxCode = defineCommand({
  name: 'documents.tax_code.create',
  permission: 'documents.write',
  description: 'Create a tax code with a rate in basis points (1800 is 18%).',
  input: s.object({
    code: code(),
    name: s.string({ min: 1, max: 255 }),
    rateBps: s.integer({ min: 0, max: 100000 }),
  }),
  async handler(cx, input): Promise<TaxCode> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const row = {
      tenant_id: store.tenantId,
      code: input.code,
      name: input.name,
      rate_bps: BigInt(input.rateBps),
      active: true,
    }
    await store.insertUnique(() => store.table('tax_code').insert(row), {
      message: `Tax code ${input.code} already exists for this tenant.`,
      fix: 'Pick a different code, or use the existing tax code.',
      details: { code: input.code },
    })
    cx.audit({
      action: 'tax_code.created',
      entityType: 'tax_code',
      entityId: input.code,
      changes: {
        name: { from: null, to: input.name },
        rate_bps: { from: null, to: String(input.rateBps) },
      },
    })
    return rowToTaxCode(row)
  },
})

export const createPostingRule = defineCommand({
  name: 'documents.posting_rule.create',
  permission: 'documents.write',
  description:
    'Add a version of the posting rule that maps a document type (optionally for one tax code) to ledger accounts by role. Documents post with the latest version.',
  input: s.object({
    documentType: s.enum(POSTABLE_TYPES),
    taxCode: s.string({ max: 32, upperCase: true }).nullable().optional(),
    version: s.integer({ min: 1 }).optional(),
    legs: s.array(
      s.object({
        role: s.string({ min: 1, max: 32 }),
        accountId: s.id(),
        direction: s.enum(['debit', 'credit']),
      }),
      { min: 1, max: 10 },
    ),
  }),
  async handler(cx, input): Promise<PostingRuleSet> {
    const allowed = TYPE_ROLES[input.documentType]
    const roles = new Set<string>()
    for (const [index, leg] of input.legs.entries()) {
      if (!allowed.includes(leg.role)) {
        throw invalidInput(
          `Role ${leg.role} is not valid for ${input.documentType} (allowed: ${allowed.join(', ')}).`,
          { path: `legs[${index}].role` },
        )
      }
      if (roles.has(leg.role)) {
        throw invalidInput(`Role ${leg.role} appears twice in the rule.`, {
          path: `legs[${index}].role`,
        })
      }
      roles.add(leg.role)
    }
    const taxCode = input.taxCode ?? ''
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    if (taxCode !== '') await store.taxCode(taxCode)
    const top = await store.latestRuleSet(input.documentType, taxCode)
    const version =
      input.version ?? (top === undefined ? 1 : Number(toBigIntValue(top.version)) + 1)
    const now = cx.runtime.clock.now()
    const setRow: PostingRuleSetRow = {
      tenant_id: store.tenantId,
      id: newId(now.getTime()),
      document_type: input.documentType,
      tax_code: taxCode,
      version: BigInt(version),
      created_at: now.toISOString(),
    }
    await store.insertUnique(() => store.table('posting_rule_set').insert(setRow), {
      message: `Posting rule ${input.documentType}/${taxCode || 'default'} v${version} already exists.`,
      fix: 'Create the next version instead of reusing one.',
      details: { type: input.documentType, taxCode: taxCode || null, version },
    })
    const legRows = input.legs.map((leg) => ({
      tenant_id: store.tenantId,
      id: newId(now.getTime()),
      rule_set_id: setRow.id,
      role: leg.role,
      account_id: leg.accountId,
      direction: leg.direction,
    }))
    for (const leg of legRows) await store.table('posting_rule_leg').insert(leg)
    cx.audit({
      action: 'posting_rule.created',
      entityType: 'posting_rule_set',
      entityId: setRow.id,
      changes: {
        document_type: { from: null, to: input.documentType },
        tax_code: { from: null, to: taxCode || null },
        version: { from: null, to: version },
        legs: {
          from: null,
          to: input.legs.map((l) => `${l.role}:${l.direction}:${l.accountId}`).join(','),
        },
      },
    })
    return rowToRuleSet(setRow, legRows)
  },
})

export const createDocument = defineCommand({
  name: 'documents.document.create',
  permission: 'documents.write',
  description:
    'Create a draft document of any type. Lines are priced in the document currency; tax comes from each line’s tax code. Idempotent on idempotencyKey.',
  input: createInput,
  async handler(cx, input): Promise<DocumentSummary> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const { type, ...rest } = input
    const { row, replayed } = await createRow(cx, store, type, rest, `create:${type}`)
    if (replayed) cx.unchanged('idempotent replay')
    return store.summary(row)
  },
})

export const updateDocument = defineCommand({
  name: 'documents.document.update',
  permission: 'documents.write',
  description:
    'Change a draft: its party, dates, lines or metadata. Fields left out keep their value; lines, when given, replace all the lines and the totals are recomputed. Only drafts change, including one returned to draft by a rejection.',
  input: s.object({
    documentId: s.id(),
    partyId: s.id().optional(),
    occurredOn: s.date().optional(),
    dueOn: s.date().nullable().optional(),
    lines: s.array(lineInput, { min: 1, max: 1000 }).optional(),
    metadata: s.record(s.json()).optional(),
  }),
  async handler(cx, input): Promise<DocumentSummary> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const row = await store.document(input.documentId, true)
    if (statusOf(row) !== 'draft') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Document ${row.id} is ${statusOf(row)}; only a draft can be changed.`,
        fix:
          statusOf(row) === 'pending_approval'
            ? 'Have it rejected to return it to draft, then change it.'
            : 'Void it and create a new document instead.',
        details: { documentId: row.id, status: statusOf(row) },
      })
    }
    const occurredOn = input.occurredOn ?? row.occurred_on
    const dueOn = input.dueOn === undefined ? row.due_on : input.dueOn
    if (dueOn !== null && dueOn < occurredOn) {
      throw invalidInput(`The document is dated ${occurredOn} but due on ${dueOn}, before it.`, {
        occurredOn,
        dueOn,
        path: 'dueOn',
      })
    }
    const changes: Record<string, { from: unknown; to: unknown }> = {}
    const patch: Partial<DocumentRow> = {}
    if (input.partyId !== undefined && input.partyId !== row.party_id) {
      const { parties } = useDeps(cx.runtime, deps)
      await parties.get(cx.ctx, input.partyId)
      changes.party_id = { from: row.party_id, to: input.partyId }
      patch.party_id = input.partyId
    }
    if (occurredOn !== row.occurred_on) {
      changes.occurred_on = { from: row.occurred_on, to: occurredOn }
      patch.occurred_on = occurredOn
    }
    if (dueOn !== row.due_on) {
      changes.due_on = { from: row.due_on, to: dueOn }
      patch.due_on = dueOn
    }
    if (input.metadata !== undefined) {
      const metadata = JSON.stringify(input.metadata)
      if (metadata !== row.metadata_json) {
        changes.metadata = { from: row.metadata_json, to: metadata }
        patch.metadata_json = metadata
      }
    }
    let newLines: ResolvedLine[] | null = null
    if (input.lines !== undefined) {
      const resolved = await resolveLines(
        cx,
        store,
        row.type as DocumentType,
        row.currency,
        input.lines,
      )
      const before = (await store.lines(row.id)).map((line) =>
        lineKey({
          description: line.description,
          itemId: toNullableString(line.item_id),
          quantity: line.quantity,
          unitPriceMinor: toBigIntValue(line.unit_price_minor),
          taxCode: toNullableString(line.tax_code),
          accountId: toNullableString(line.account_id),
          lot: toNullableString(line.lot),
          expiresOn: toNullableString(line.expires_on),
        }),
      )
      const after = resolved.map((line) =>
        lineKey({ ...line, unitPriceMinor: line.unitPrice.amount }),
      )
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        newLines = resolved
        const subtotal = resolved.reduce((sum, line) => sum + line.amountMinor, 0n)
        const tax = resolved.reduce((sum, line) => sum + line.taxMinor, 0n)
        changes.lines = { from: before.length, to: resolved.length }
        for (const [field, from, to] of [
          ['subtotal_minor', toBigIntValue(row.subtotal_minor), subtotal],
          ['tax_minor', toBigIntValue(row.tax_minor), tax],
          ['total_minor', toBigIntValue(row.total_minor), subtotal + tax],
        ] as const) {
          if (from !== to) changes[field] = { from: from.toString(), to: to.toString() }
        }
        patch.subtotal_minor = subtotal
        patch.tax_minor = tax
        patch.total_minor = subtotal + tax
      }
    }
    if (Object.keys(changes).length === 0) {
      cx.unchanged('nothing to change')
      return store.summary(row)
    }
    if (Object.keys(patch).length > 0) {
      await store.table('document').update().set(patch).where('id', '=', row.id).execute()
    }
    if (newLines !== null) {
      await store.table('document_line').deleteFrom().where('document_id', '=', row.id).execute()
      await insertLines(store, row.id, row.currency, newLines, cx.runtime.clock.now())
    }
    cx.audit({ action: 'document.updated', entityType: 'document', entityId: row.id, changes })
    cx.emit({
      type: 'document.updated',
      payload: { documentId: row.id, fields: Object.keys(changes) },
      aggregateType: 'document',
      aggregateId: row.id,
    })
    return store.summary(await store.document(row.id))
  },
})

export const issueDocument = defineCommand({
  name: 'documents.document.issue',
  permission: 'documents.post',
  description:
    'Create and post a document in one step (an invoice unless type says otherwise). When the approval rule covers its total it is submitted for approval instead, and posts once approved. Needs documents.write as well.',
  input: issueInput,
  async handler(cx, input): Promise<DocumentSummary> {
    if (cx.ctx.permissions?.has('documents.write') !== true) {
      throw new ErpError({
        code: knownErrorCodes.FORBIDDEN,
        message: `Actor ${cx.ctx.actor.id} lacks documents.write, which issuing a document needs besides documents.post.`,
        fix: 'Grant documents.write, or create the draft and post it as separate steps.',
        details: { permission: 'documents.write' },
      })
    }
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const { type = 'invoice', ...rest } = input
    const { row, replayed } = await createRow(cx, store, type, rest, `issue:${type}`)
    if (replayed) {
      cx.unchanged('idempotent replay')
      return store.summary(row)
    }
    const { approvals } = useDeps(cx.runtime, deps)
    if (await approvals.isRequired(cx.ctx, APPROVAL_ENTITY, totalOf(row))) {
      return store.summary(await submitRow(cx, store, await store.document(row.id, true)))
    }
    return store.summary(await postRow(cx, store, row.id))
  },
})

export const submitDocument = defineCommand({
  name: 'documents.document.submit',
  permission: 'documents.submit',
  description:
    'Submit a draft for approval. Below the rule threshold it is approved at once; otherwise it waits for documents.document.approve.',
  input: s.object({ documentId: s.id() }),
  async handler(cx, input): Promise<DocumentSummary> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    return store.summary(await submitRow(cx, store, await store.document(input.documentId, true)))
  },
})

export const approveDocument = defineCommand({
  name: APPROVE_COMMAND,
  permission: 'documents.approve',
  description:
    'Approve or reject a document pending approval. The submitter cannot decide, each approver decides once, and the rule sets how many approvals it needs. Rejection returns it to draft.',
  input: s.object({
    documentId: s.id(),
    decision: s.enum(['approve', 'reject']),
    note: s.string({ max: 2000 }).optional(),
  }),
  async handler(cx, input): Promise<DocumentSummary> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const row = await store.document(input.documentId, true)
    if (row.status !== 'pending_approval') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Document ${documentLabel(row)} is ${row.status}, not pending approval.`,
        fix:
          row.status === 'draft'
            ? 'Submit it first with documents.document.submit.'
            : 'Only a document pending approval can be decided.',
        details: { documentId: row.id, status: row.status },
      })
    }
    const { approvals } = useDeps(cx.runtime, deps)
    const request = await approvals.latest(cx.ctx, APPROVAL_ENTITY, row.id)
    if (request === null || request.status !== 'pending') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Document ${documentLabel(row)} is pending approval but has no pending approval request.`,
        fix: 'Void the document and create it again, or run documents.verify to find the inconsistency.',
        details: { documentId: row.id, requestId: request?.id ?? null },
      })
    }
    const decided = await approvals.decide(cx.ctx, request.id, input.decision, input.note)
    const status: DocumentStatus =
      decided.status === 'approved'
        ? 'approved'
        : decided.status === 'rejected'
          ? 'draft'
          : 'pending_approval'
    const next = status === row.status ? row : await store.transition(row, { status })
    cx.audit({
      action:
        status === 'approved'
          ? 'document.approved'
          : status === 'draft'
            ? 'document.rejected'
            : 'document.approval_recorded',
      entityType: 'document',
      entityId: row.id,
      changes: {
        status: { from: row.status, to: status },
        approval_request_id: { from: null, to: request.id },
        decision: { from: null, to: input.decision },
      },
    })
    if (status !== row.status) {
      cx.emit({
        type: status === 'approved' ? 'document.approved' : 'document.rejected',
        payload: { documentId: row.id, approvalRequestId: request.id, actorId: cx.ctx.actor.id },
        aggregateType: 'document',
        aggregateId: row.id,
      })
    }
    return store.summary(next)
  },
})

export const postDocument = defineCommand({
  name: 'documents.document.post',
  permission: 'documents.post',
  description:
    'Post a draft or approved document to the ledger with its posting rule. A draft the approval rule covers must be approved first (APPROVAL_REQUIRED).',
  input: s.object({ documentId: s.id() }),
  async handler(cx, input): Promise<DocumentSummary> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    return store.summary(await postRow(cx, store, input.documentId))
  },
})

export const voidDocument = defineCommand({
  name: 'documents.document.void',
  permission: 'documents.void',
  description:
    'Void a document. A posted one has its journal reversed (on reversalDate, default its own date); a pending approval request is cancelled. Documents with allocated payments must be unallocated first.',
  input: s.object({
    documentId: s.id(),
    reason: s.string({ min: 1, max: 500 }),
    reversalDate: s.date().optional(),
  }),
  async handler(cx, input): Promise<DocumentSummary> {
    const { ledger, approvals } = useDeps(cx.runtime, deps)
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const seen = await store.document(input.documentId)
    if (seen.status === 'posted')
      await ledger.lockPeriod(cx.ctx, input.reversalDate ?? seen.occurred_on)
    const row = await store.document(input.documentId, true)
    if (row.status === 'posted' && seen.status !== 'posted') {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Document ${documentLabel(row)} was posted while it was being voided.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
        details: { documentId: row.id },
      })
    }
    assertTransition(row.id, statusOf(row), 'void', 'voided')
    const signed = (await store.fiscalRows(row.id)).filter((record) => record.status === 'signed')
    if (signed.length > 0) {
      throw new ErpError({
        code: DOCUMENT_FISCALISED,
        message: `Document ${documentLabel(row)} is signed by ${signed.map((record) => record.authority).join(', ')} and cannot be voided.`,
        fix: 'Issue a credit note for the document instead, and record its result the same way.',
        details: { documentId: row.id, authorities: signed.map((record) => record.authority) },
      })
    }
    if (row.status === 'pending_approval') {
      const request = await approvals.latest(cx.ctx, APPROVAL_ENTITY, row.id)
      if (request !== null)
        await approvals.cancel(cx.ctx, request.id, `document voided: ${input.reason}`)
    }
    let reversalId: string | null = null
    const journalId = toNullableString(row.journal_id)
    if (row.status === 'posted' && journalId !== null) {
      const reversal = await ledger.reverse(cx.ctx, journalId, {
        idempotencyKey: `document:${row.id}:void`,
        ...(input.reversalDate === undefined ? {} : { occurredOn: input.reversalDate }),
      })
      reversalId = reversal.journal.id
    }
    const next = await store.transition(row, { status: 'void', void_reason: input.reason })
    cx.audit({
      action: 'document.voided',
      entityType: 'document',
      entityId: row.id,
      changes: {
        status: { from: row.status, to: 'void' },
        void_reason: { from: null, to: input.reason },
        ...(reversalId === null ? {} : { reversal_journal_id: { from: null, to: reversalId } }),
      },
    })
    cx.emit({
      type: 'document.voided',
      payload: {
        documentId: row.id,
        type: row.type,
        number: row.number,
        reason: input.reason,
        reversalJournalId: reversalId,
      },
      aggregateType: 'document',
      aggregateId: row.id,
    })
    return store.summary(next)
  },
})

export const DOCUMENT_FISCALISED = 'DOCUMENT_FISCALISED'
export const FISCAL_TRANSITION_INVALID = 'FISCAL_TRANSITION_INVALID'

const FISCAL_STATUSES = ['pending', 'signed', 'failed'] as const
const FISCAL_POSTED: readonly DocumentStatus[] = ['posted', 'partially_paid', 'paid']

interface FiscalValues {
  status: string
  fiscal_number: string | null
  verification_code: string | null
  qr_payload: string | null
  device_id: string | null
  signed_at: string | null
  error_code: string | null
  error_message: string | null
}

export const recordFiscalResult = defineCommand({
  name: 'documents.fiscal.record',
  permission: 'documents.fiscal',
  description:
    "Record a fiscal authority's answer for a posted document: pending, signed or failed. One record per document and authority; a failed one can go back to pending for a retry, and a signed one is final. A document with a signed record cannot be voided.",
  input: s.object({
    documentId: s.id(),
    authority: s.string({ min: 1, max: 64 }),
    status: s.enum(FISCAL_STATUSES),
    fiscalNumber: s.string({ min: 1, max: 191 }).optional(),
    verificationCode: s.string({ min: 1, max: 191 }).optional(),
    qrPayload: s.string({ min: 1, max: 4000 }).optional(),
    deviceId: s.string({ min: 1, max: 191 }).optional(),
    signedAt: s.string({ min: 1, max: 40 }).optional(),
    errorCode: s.string({ min: 1, max: 64 }).optional(),
    errorMessage: s.string({ min: 1, max: 1000 }).optional(),
  }),
  async handler(cx, input): Promise<DocumentSummary> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const row = await store.document(input.documentId, true)
    if (!FISCAL_POSTED.includes(statusOf(row))) {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Document ${documentLabel(row)} is ${row.status}; only a posted document has a fiscal result.`,
        fix: 'Record the result after the document is posted (on document.posted), and not for a voided document.',
        details: { documentId: row.id, status: row.status },
      })
    }
    const now = cx.runtime.clock.now().toISOString()
    const next = fiscalValues(input)
    const stored = { ...next, signed_at: next.signed_at ?? (next.status === 'signed' ? now : null) }
    const existing = await store
      .table('document_fiscal')
      .select()
      .where('document_id', '=', row.id)
      .where('authority', '=', input.authority)
      .executeTakeFirst()
    if (existing === undefined) {
      try {
        await store.table('document_fiscal').insert({
          document_id: row.id,
          authority: input.authority,
          ...stored,
          updated_at: now,
        })
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `A concurrent change recorded a fiscal result for document ${row.id} and ${input.authority}.`,
          fix: 'Retry the whole transaction.',
          retryable: true,
          details: { documentId: row.id, authority: input.authority },
        })
      }
      cx.audit({
        action: 'document.fiscal_recorded',
        entityType: 'document',
        entityId: row.id,
        changes: {
          authority: { from: null, to: input.authority },
          status: { from: null, to: next.status },
        },
      })
      return store.summary(row)
    }
    if (sameFiscal(existing, next)) {
      cx.unchanged('the same result is already recorded')
      return store.summary(row)
    }
    if (
      existing.status === 'signed' ||
      (existing.status === 'failed' && next.status === 'signed')
    ) {
      throw new ErpError({
        code: FISCAL_TRANSITION_INVALID,
        message: `The ${input.authority} record of document ${documentLabel(row)} is ${existing.status} and cannot become ${next.status}.`,
        fix:
          existing.status === 'signed'
            ? 'A signed record is final. Issue a credit note to correct the document.'
            : 'Record it as pending first, then as signed once the authority answers.',
        details: {
          documentId: row.id,
          authority: input.authority,
          from: existing.status,
          to: next.status,
        },
      })
    }
    const updated = await store
      .table('document_fiscal')
      .update()
      .set({ ...stored, updated_at: now })
      .where('document_id', '=', row.id)
      .where('authority', '=', input.authority)
      .where('status', '=', existing.status)
      .execute()
    if (updated[0] === undefined || updated[0].numUpdatedRows === 0n) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `The ${input.authority} record of document ${row.id} changed while it was being updated.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
        details: { documentId: row.id, authority: input.authority },
      })
    }
    cx.audit({
      action: 'document.fiscal_recorded',
      entityType: 'document',
      entityId: row.id,
      changes: {
        authority: { from: input.authority, to: input.authority },
        status: { from: existing.status, to: next.status },
      },
    })
    return store.summary(row)
  },
})

function fiscalValues(input: RecordFiscalResultInput): FiscalValues {
  const refuse = (field: string, why: string): never => {
    throw invalidInput(`${field} ${why}.`, { field, status: input.status })
  }
  const stray = (fields: Record<string, string | undefined>, allowed: string): void => {
    for (const [field, value] of Object.entries(fields)) {
      if (value !== undefined)
        refuse(field, `is not recorded for a ${input.status} result; ${allowed}`)
    }
  }
  const proof = {
    fiscalNumber: input.fiscalNumber,
    verificationCode: input.verificationCode,
    qrPayload: input.qrPayload,
    signedAt: input.signedAt,
  }
  const failure = { errorCode: input.errorCode, errorMessage: input.errorMessage }
  let signedAt: string | null = null
  if (input.status === 'signed') {
    if (input.fiscalNumber === undefined) refuse('fiscalNumber', 'is required for a signed result')
    stray(failure, 'send it with a failed result')
    if (input.signedAt !== undefined) {
      const parsed = new Date(input.signedAt)
      if (Number.isNaN(parsed.getTime())) refuse('signedAt', 'must be an ISO 8601 date and time')
      signedAt = parsed.toISOString()
    }
  } else if (input.status === 'failed') {
    if (input.errorCode === undefined) refuse('errorCode', 'is required for a failed result')
    stray(proof, 'send it with a signed result')
  } else {
    stray({ ...proof, ...failure }, 'send it with a signed or failed result')
  }
  return {
    status: input.status,
    fiscal_number: input.fiscalNumber ?? null,
    verification_code: input.verificationCode ?? null,
    qr_payload: input.qrPayload ?? null,
    device_id: input.deviceId ?? null,
    signed_at: signedAt,
    error_code: input.errorCode ?? null,
    error_message: input.errorMessage ?? null,
  }
}

/** Whether a stored record already says what `next` would store. A signed time is compared only when the caller gave one. */
function sameFiscal(existing: DocumentFiscalRow, next: FiscalValues): boolean {
  return (
    existing.status === next.status &&
    toNullableString(existing.fiscal_number) === next.fiscal_number &&
    toNullableString(existing.verification_code) === next.verification_code &&
    toNullableString(existing.qr_payload) === next.qr_payload &&
    toNullableString(existing.device_id) === next.device_id &&
    toNullableString(existing.error_code) === next.error_code &&
    toNullableString(existing.error_message) === next.error_message &&
    (next.signed_at === null || toNullableIso(existing.signed_at) === next.signed_at)
  )
}

export const applyAllocation = defineCommand({
  name: 'documents.allocation.apply',
  permission: 'documents.write',
  internal: true,
  description:
    'Settle (positive delta) or release (negative delta) part of a posted document for a payment allocation, and return the account the allocation clears.',
  input: s.object({
    documentId: s.id(),
    delta: s.money({ nonZero: true }),
    partyId: s.id().optional(),
  }),
  async handler(cx, input): Promise<AppliedAllocation> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    // Row-lock before the read-modify-write of paid_minor: concurrent
    // allocations against one document must serialise, or one is lost.
    const row = await store.document(input.documentId, true)
    const label = documentLabel(row)
    if (input.partyId !== undefined && row.party_id !== input.partyId) {
      throw invalidInput(
        `Document ${label} belongs to party ${row.party_id}, not ${input.partyId}.`,
        { documentId: row.id },
        'Allocate a payment only against documents of the same party.',
      )
    }
    if (row.currency !== input.delta.currency) {
      throw invalidInput(
        `Allocation is ${input.delta.currency}, document ${label} is ${row.currency}.`,
        {
          documentId: row.id,
        },
      )
    }
    if (!POSTED.includes(statusOf(row))) {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Document ${label} is ${row.status}; only posted documents accept allocations.`,
        fix: 'Post the document before allocating payments against it.',
        details: { documentId: row.id, status: row.status },
      })
    }
    const total = toBigIntValue(row.total_minor)
    const paid = toBigIntValue(row.paid_minor)
    const nextPaid = paid + input.delta.amount
    if (nextPaid < 0n) {
      throw invalidInput(
        `Releasing ${-input.delta.amount} minor units would take document ${label} below zero paid.`,
        {
          documentId: row.id,
          paid: paid.toString(),
        },
      )
    }
    if (nextPaid > total) {
      throw invalidInput(
        `Allocating ${input.delta.amount} minor units exceeds the ${total - paid} outstanding on document ${label}.`,
        { documentId: row.id, outstanding: (total - paid).toString() },
        'Allocate at most the outstanding amount; the rest of the payment stays unallocated.',
      )
    }
    const ruleId = toNullableString(row.rule_id)
    const role = settlementRole(row.type as DocumentType)
    const leg =
      ruleId === null ? undefined : (await store.legs(ruleId)).find((l) => l.role === role)
    if (leg === undefined) {
      throw invalidInput(
        `The posting rule document ${label} posted with has no ${role} leg to settle against.`,
        { documentId: row.id, role },
        `Payments settle against the ${role} account; post such documents with a rule that has a ${role} leg.`,
      )
    }
    const status = paidStatus(nextPaid, total)
    if (status !== row.status) assertTransition(row.id, statusOf(row), status, `moved to ${status}`)
    await store
      .table('document')
      .update()
      .set({ paid_minor: nextPaid, status })
      .where('id', '=', row.id)
      .execute()
    cx.audit({
      action: input.delta.isPositive() ? 'document.payment_allocated' : 'document.payment_released',
      entityType: 'document',
      entityId: row.id,
      changes: {
        paid_minor: { from: paid.toString(), to: nextPaid.toString() },
        status: { from: row.status, to: status },
      },
    })
    if (status === 'paid' && row.status !== 'paid') {
      cx.emit({
        type: 'document.paid',
        payload: { documentId: row.id, total: total.toString(), currency: row.currency },
        aggregateType: 'document',
        aggregateId: row.id,
      })
    }
    return {
      document: await store.summary({ ...row, paid_minor: nextPaid, status }),
      settlementAccountId: leg.account_id,
    }
  },
})

export const getDocument = defineQuery({
  name: 'documents.document.get',
  permission: 'documents.read',
  description: 'One document with its lines, totals, amount paid and metadata.',
  input: s.object({ documentId: s.id() }),
  async handler(cx, input): Promise<DocumentSummary> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    return store.summary(await store.document(input.documentId))
  },
})

export const listDocuments = defineQuery({
  name: 'documents.document.list',
  permission: 'documents.read',
  description: 'Documents, newest first, optionally filtered by type, status and party.',
  input: s.object({
    type: s.enum(DOCUMENT_TYPES).optional(),
    status: s.enum(DOCUMENT_STATUSES).optional(),
    partyId: s.id().optional(),
    limit: s.integer({ min: 1, max: 500 }).optional(),
    offset: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<DocumentSummary[]> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    return store.list({ ...input, limit: input.limit ?? 100, offset: input.offset ?? 0 })
  },
})

export const listTaxCodes = defineQuery({
  name: 'documents.tax_code.list',
  permission: 'documents.read',
  description: 'Tax codes, by code.',
  input: s.object({}),
  async handler(cx): Promise<TaxCode[]> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    return (await store.taxCodes()).map(rowToTaxCode)
  },
})

export const listPostingRules = defineQuery({
  name: 'documents.posting_rule.list',
  permission: 'documents.read',
  description: 'Posting rule versions with their legs, newest version first per type and tax code.',
  input: s.object({ documentType: s.enum(POSTABLE_TYPES).optional() }),
  async handler(cx, input): Promise<PostingRuleSet[]> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    return store.ruleSets(input.documentType)
  },
})

export const paidAmounts = defineQuery({
  name: 'documents.document.paid',
  permission: 'documents.read',
  internal: true,
  description: 'Amount paid per document, in minor units, for reconciliation by payments.',
  input: s.object({ documentIds: s.array(s.id(), { max: 10000 }) }),
  async handler(cx, input): Promise<Record<string, bigint>> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    if (input.documentIds.length === 0) return {}
    const rows = await store
      .table('document')
      .select()
      .where('id', 'in', [...input.documentIds])
      .execute()
    return Object.fromEntries(rows.map((row) => [row.id, toBigIntValue(row.paid_minor)]))
  },
})

export const verifyDocuments = defineQuery({
  name: 'documents.verify',
  permission: 'documents.read',
  description:
    'Check every document: totals equal the sum of its lines, status agrees with the amount paid, posted documents have a number and a journal, unposted ones have no journal.',
  input: s.object({}),
  async handler(cx): Promise<DocumentsVerifyResult> {
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const documents = await store.allDocuments()
    const lineTotals = await store.lineTotals()
    const issues: DocumentIssue[] = []
    for (const row of documents) {
      const status = statusOf(row)
      const subtotal = toBigIntValue(row.subtotal_minor)
      const tax = toBigIntValue(row.tax_minor)
      const total = toBigIntValue(row.total_minor)
      const paid = toBigIntValue(row.paid_minor)
      const lines = lineTotals.get(row.id) ?? { amount: 0n, tax: 0n }
      if (lines.amount !== subtotal || lines.tax !== tax || subtotal + tax !== total) {
        issues.push({
          kind: 'totals_mismatch',
          documentId: row.id,
          message: `Totals ${subtotal}+${tax}=${total} do not match lines ${lines.amount}+${lines.tax}.`,
        })
      }
      const expected = POSTED.includes(status)
        ? paidStatus(paid, total)
        : paid === 0n
          ? status
          : null
      if (expected !== status || paid > total) {
        issues.push({
          kind: 'status_mismatch',
          documentId: row.id,
          message: `Status ${status} does not agree with ${paid} paid of ${total}.`,
        })
      }
      const journal = toNullableString(row.journal_id)
      if (POSTED.includes(status) && journal === null) {
        issues.push({
          kind: 'journal_missing',
          documentId: row.id,
          message: `A ${status} document has no journal.`,
        })
      }
      if (
        (status === 'draft' || status === 'pending_approval' || status === 'approved') &&
        journal !== null
      ) {
        issues.push({
          kind: 'journal_unexpected',
          documentId: row.id,
          message: `A ${status} document has journal ${journal}.`,
        })
      }
      if (POSTED.includes(status) && row.number === null) {
        issues.push({
          kind: 'number_missing',
          documentId: row.id,
          message: `A ${status} document has no number.`,
        })
      }
    }
    return { valid: issues.length === 0, documentsChecked: documents.length, issues }
  },
})

export const documentsCommands = [
  createTaxCode,
  createPostingRule,
  createDocument,
  updateDocument,
  issueDocument,
  submitDocument,
  approveDocument,
  postDocument,
  voidDocument,
  recordFiscalResult,
  applyAllocation,
]

export const agingReportQuery = defineQuery({
  name: 'documents.report.aging',
  permission: 'documents.read',
  description:
    'Receivables or payables aging: open invoices or bills by party and currency, bucketed by days overdue (current, 1-30, 31-60, 61-90, over 90 by default).',
  input: s.object({
    kind: s.enum(['receivable', 'payable'] as const),
    asOf: s.date().optional(),
    currency: s.currency().optional(),
    buckets: s.array(s.integer({ min: 1, max: 3650 }), { min: 1, max: 10 }).optional(),
  }),
  async handler(cx, input): Promise<AgingReport> {
    const buckets = agingBuckets(input.buckets ?? DEFAULT_AGING_BUCKETS)
    const asOf = input.asOf ?? cx.runtime.clock.now().toISOString().slice(0, 10)
    const store = await DocumentsStore.open(cx.runtime, cx.ctx)
    const rows = await store.openDocuments(AGING_TYPES[input.kind], asOf, input.currency)
    const open = rows.map((row) => ({
      partyId: row.party_id,
      currency: row.currency,
      occurredOn: row.occurred_on,
      dueOn: toNullableString(row.due_on),
      outstandingMinor: toBigIntValue(row.total_minor) - toBigIntValue(row.paid_minor),
    }))
    const { parties } = useDeps(cx.runtime, deps)
    const names = await parties.names(cx.ctx, [...new Set(open.map((row) => row.partyId))])
    return agingReport(input.kind, asOf, buckets, open, names)
  },
})

export const documentsQueries = [
  getDocument,
  listDocuments,
  listTaxCodes,
  listPostingRules,
  paidAmounts,
  verifyDocuments,
  agingReportQuery,
]

/** The documents module's public operations by name, with their input and result types, for typed clients. */
export type DocumentsOperations = PublicOperations<
  (typeof documentsCommands)[number] | (typeof documentsQueries)[number]
>
