import { createHash } from 'node:crypto'
import type { ApprovalService } from '@pimacore/approvals'
import type { CatalogService } from '@pimacore/catalog'
import {
  assertIsoDate as assertDate,
  assertPermission,
  type Ctx,
  defineModule,
  divideRound,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  Money,
  newId,
  normaliseCurrencyCode as normaliseCurrency,
  SERIES_PATTERN,
  type SqlExecutor,
} from '@pimacore/core'
import type { LedgerService, RuleLineInput } from '@pimacore/ledger'
import type { PartyService } from '@pimacore/parties'
import {
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  isUniqueViolation,
  type Kysely,
  kyselyFor,
  scopedTable,
  sql,
  tableMigrations,
  toBigIntValue,
  toBoolValue,
  toNullableString,
} from '@pimacore/storage'
import { documentsTables } from './schema'

export type DocumentType = 'quote' | 'order' | 'invoice' | 'bill' | 'credit_note' | 'receipt'

export type DocumentStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'posted'
  | 'partially_paid'
  | 'paid'
  | 'void'

export interface DocumentLineInput {
  readonly description: string
  readonly itemId?: string | null
  /** Decimal string: quantities are exact, never floats. */
  readonly quantity: string
  readonly unitPrice: Money
  readonly taxCode?: string | null
}

export interface IssueInvoiceInput {
  readonly partyId: string
  readonly currency: string
  readonly occurredOn?: string
  readonly idempotencyKey: string
  readonly series?: string
  readonly lines: readonly DocumentLineInput[]
  /** Host extension data. Never used for ledger semantics. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface DocumentLine {
  readonly description: string
  readonly quantity: string
  readonly unitPrice: Money
  readonly amount: Money
  readonly taxCode: string | null
}

export interface DocumentSummary {
  readonly id: string
  readonly type: DocumentType
  readonly series: string
  readonly number: string
  readonly partyId: string
  readonly currency: string
  readonly status: DocumentStatus
  readonly occurredOn: string
  readonly subtotal: Money
  readonly tax: Money
  readonly total: Money
  readonly journalId: string | null
  readonly lines: readonly DocumentLine[]
}

export interface TaxCode {
  readonly code: string
  readonly name: string
  readonly rateBps: number
  readonly active: boolean
}

export interface PostingRuleLeg {
  readonly role: string
  readonly accountId: string
  readonly direction: 'debit' | 'credit'
}

export interface PostingRuleSet {
  readonly id: string
  readonly documentType: DocumentType
  readonly taxCode: string | null
  readonly version: number
  readonly legs: readonly PostingRuleLeg[]
}

export interface CreateTaxCodeInput {
  readonly code: string
  readonly name: string
  readonly rateBps: number
}

export interface CreatePostingRuleInput {
  readonly documentType: DocumentType
  readonly taxCode?: string | null
  readonly version?: number
  readonly legs: readonly PostingRuleLeg[]
}

export interface DocumentService {
  issueInvoice(ctx: Ctx, input: IssueInvoiceInput): Promise<DocumentSummary>
  createDraft(ctx: Ctx, type: DocumentType, input: IssueInvoiceInput): Promise<DocumentSummary>
  submitForApproval(ctx: Ctx, documentId: string): Promise<DocumentSummary>
  post(ctx: Ctx, documentId: string): Promise<DocumentSummary>
  void(ctx: Ctx, documentId: string, reason: string): Promise<DocumentSummary>
  get(ctx: Ctx, documentId: string): Promise<DocumentSummary>
  createTaxCode(ctx: Ctx, input: CreateTaxCodeInput): Promise<TaxCode>
  listTaxCodes(ctx: Ctx): Promise<readonly TaxCode[]>
  createPostingRule(ctx: Ctx, input: CreatePostingRuleInput): Promise<PostingRuleSet>
  /**
   * Apply a signed allocation delta from payments: positive increases the
   * amount settled against this document, negative unallocates. Paid status
   * is derived from the running total on every call.
   */
  applyAllocation(ctx: Ctx, documentId: string, delta: Money): Promise<DocumentSummary>
  /**
   * The settlement account a payment allocation clears against (receivable
   * for invoices, payable for bills), resolved from the posting rule that
   * posted this document.
   */
  allocationAccount(ctx: Ctx, documentId: string): Promise<string>
}

export interface DocumentRow {
  tenant_id: string
  id: string
  type: string
  series: string
  number: string
  party_id: string
  currency: string
  status: string
  occurred_on: string
  subtotal_minor: bigint
  tax_minor: bigint
  total_minor: bigint
  paid_minor: bigint
  journal_id: string | null
  rule_id: string | null
  rule_version: bigint | null
  void_reason: string | null
  created_at: string
}

export interface DocumentLineRow {
  tenant_id: string
  id: string
  document_id: string
  description: string
  item_id: string | null
  quantity: string
  unit_price_minor: bigint
  currency: string
  amount_minor: bigint
  tax_minor: bigint
  tax_code: string | null
  sort_order: bigint
}

export interface DocumentCounterRow {
  tenant_id: string
  series: string
  document_type: string
  next_value: bigint
}

export interface DocumentIdempotencyRow {
  tenant_id: string
  key: string
  request_hash: string
  document_id: string
  created_at: string
}

export interface PostingRuleSetRow {
  tenant_id: string
  id: string
  document_type: string
  tax_code: string
  version: bigint
  created_at: string
}

export interface PostingRuleLegRow {
  tenant_id: string
  id: string
  rule_set_id: string
  role: string
  account_id: string
  direction: string
}

export interface TaxCodeRow {
  tenant_id: string
  code: string
  name: string
  rate_bps: bigint
  active: boolean
}

export interface DocumentsDatabase {
  document: DocumentRow
  document_line: DocumentLineRow
  document_counter: DocumentCounterRow
  document_idempotency: DocumentIdempotencyRow
  posting_rule_set: PostingRuleSetRow
  posting_rule_leg: PostingRuleLegRow
  tax_code: TaxCodeRow
}

const DOCUMENT_TYPES: readonly DocumentType[] = [
  'quote',
  'order',
  'invoice',
  'bill',
  'credit_note',
  'receipt',
]
const POSTABLE_TYPES: readonly DocumentType[] = ['invoice', 'bill', 'credit_note', 'receipt']
const TAX_CODE_PATTERN = SERIES_PATTERN

/** Roles a posting rule may use per document type; amounts come from the document totals. */
const TYPE_ROLES: Readonly<Record<DocumentType, readonly string[]>> = {
  quote: [],
  order: [],
  invoice: ['receivable', 'revenue', 'tax'],
  bill: ['expense', 'tax_input', 'payable'],
  credit_note: ['receivable', 'revenue', 'tax'],
  receipt: ['cash', 'receivable'],
}

const DEFAULT_SERIES: Readonly<Record<DocumentType, string>> = {
  quote: 'QUOTE',
  order: 'ORD',
  invoice: 'INV',
  bill: 'BILL',
  credit_note: 'CN',
  receipt: 'RCPT',
}

interface ParsedQuantity {
  readonly numerator: bigint
  readonly denominator: bigint
}

function parseQuantity(value: string): ParsedQuantity {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (match === null) {
    throw invalidInput(
      `Quantity must be an exact decimal string, received ${JSON.stringify(value)}.`,
      {
        quantity: value,
      },
    )
  }
  const fraction = match[3] ?? ''
  const digits = `${match[2] ?? '0'}${fraction}`
  const numerator = BigInt(digits) * (match[1] === '-' ? -1n : 1n)
  if (numerator <= 0n) {
    throw invalidInput(`Quantity must be positive, received ${JSON.stringify(value)}.`, {
      quantity: value,
    })
  }
  return { numerator, denominator: 10n ** BigInt(fraction.length) }
}

function notFound(message: string, fix: string, details: Record<string, unknown>): ErpError {
  return new ErpError({ code: knownErrorCodes.NOT_FOUND, message, fix, details })
}

export function createDocumentsService(runtime: ModuleRuntime): DocumentService {
  const engine = engineForKind(runtime.dialect)

  const ledger = (): LedgerService => runtime.services.ledger as LedgerService
  const partiesSvc = (): PartyService => runtime.services.parties as PartyService
  const catalogSvc = (): CatalogService => runtime.services.catalog as CatalogService
  const approvalsSvc = (): ApprovalService => runtime.services.approvals as ApprovalService

  const dbOf = async (
    ctx: Ctx,
  ): Promise<{ db: Kysely<DocumentsDatabase>; tenantId: string; executor: SqlExecutor }> => {
    const scoped = await runtime.resolveDb(ctx)
    return {
      db: kyselyFor<DocumentsDatabase>(scoped, engine),
      tenantId: scoped.tenantId,
      executor: scoped.executor,
    }
  }

  async function loadDocument(
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    documentId: string,
  ): Promise<DocumentRow> {
    const row = await scopedTable(db, tenantId, 'document')
      .select()
      .where('id', '=', documentId)
      .executeTakeFirst()
    if (row === undefined) {
      throw notFound(
        `Document ${documentId} does not exist for this tenant.`,
        'Create the document first, or correct the document id.',
        { documentId },
      )
    }
    return row
  }

  async function loadLines(
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    documentId: string,
  ): Promise<DocumentLineRow[]> {
    return scopedTable(db, tenantId, 'document_line')
      .select()
      .where('document_id', '=', documentId)
      .orderBy('sort_order', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  function rowToSummary(row: DocumentRow, lines: readonly DocumentLineRow[]): DocumentSummary {
    const currency = row.currency
    return {
      id: row.id,
      type: row.type as DocumentType,
      series: row.series,
      number: row.number,
      partyId: row.party_id,
      currency,
      status: row.status as DocumentStatus,
      occurredOn: row.occurred_on,
      subtotal: Money.of(toBigIntValue(row.subtotal_minor), currency),
      tax: Money.of(toBigIntValue(row.tax_minor), currency),
      total: Money.of(toBigIntValue(row.total_minor), currency),
      journalId: toNullableString(row.journal_id),
      lines: lines.map((line) => ({
        description: line.description,
        quantity: line.quantity,
        unitPrice: Money.of(toBigIntValue(line.unit_price_minor), line.currency),
        amount: Money.of(toBigIntValue(line.amount_minor), line.currency),
        taxCode: toNullableString(line.tax_code),
      })),
    }
  }

  async function summaryOf(
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    row: DocumentRow,
  ): Promise<DocumentSummary> {
    return rowToSummary(row, await loadLines(db, tenantId, row.id))
  }

  async function updateStatus(
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    documentId: string,
    from: readonly string[],
    patch: Partial<DocumentRow>,
  ): Promise<boolean> {
    const updated = await scopedTable(db, tenantId, 'document')
      .update()
      .set(patch)
      .where('id', '=', documentId)
      .where('status', 'in', [...from])
      .execute()
    return updated[0] !== undefined && updated[0].numUpdatedRows > 0n
  }

  /** Bring a pending_approval document in line with the latest approval decision. */
  async function syncApproval(
    ctx: Ctx,
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    row: DocumentRow,
  ): Promise<DocumentRow> {
    if (row.status !== 'pending_approval') return row
    const latest = await approvalsSvc().findForEntity(ctx, 'document', row.id)
    if (latest === null || latest.status !== 'approved') return row
    const moved = await updateStatus(db, tenantId, row.id, ['pending_approval'], {
      status: 'approved',
    })
    if (!moved) return loadDocument(db, tenantId, row.id)
    await runtime.audit(ctx, {
      action: 'document.approved',
      entityType: 'document',
      entityId: row.id,
      changes: {
        status: { from: 'pending_approval', to: 'approved' },
        approval_request_id: { from: null, to: latest.id },
      },
    })
    return { ...row, status: 'approved' }
  }

  async function nextNumber(
    db: Kysely<DocumentsDatabase>,
    executor: SqlExecutor,
    tenantId: string,
    series: string,
    type: DocumentType,
  ): Promise<string> {
    const counters = scopedTable(db, tenantId, 'document_counter')
    const existing = await counters
      .select()
      .where('series', '=', series)
      .where('document_type', '=', type)
      .executeTakeFirst()
    if (existing === undefined) {
      await insertToleratingUnique(executor, runtime.dialect, async () => {
        await counters.insert({ series, document_type: type, next_value: 0n })
      })
    }
    await exclusiveLock(
      counters.select().where('series', '=', series).where('document_type', '=', type),
      engine,
    ).executeTakeFirst()
    await counters
      .update()
      .set({ next_value: sql<bigint>`next_value + 1` })
      .where('series', '=', series)
      .where('document_type', '=', type)
      .execute()
    const after = await counters
      .select()
      .where('series', '=', series)
      .where('document_type', '=', type)
      .executeTakeFirst()
    if (after === undefined) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Document counter for ${series}/${type} vanished mid-allocation.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
      })
    }
    return Number(toBigIntValue(after.next_value)).toString().padStart(6, '0')
  }

  interface ResolvedLine {
    readonly description: string
    readonly itemId: string | null
    readonly quantity: string
    readonly unitPrice: Money
    readonly amount: Money
    readonly taxCode: string | null
    readonly tax: Money
  }

  async function resolveLines(
    ctx: Ctx,
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    currency: string,
    inputs: readonly DocumentLineInput[],
  ): Promise<ResolvedLine[]> {
    if (inputs.length === 0) {
      throw invalidInput('A document needs at least one line.')
    }
    const out: ResolvedLine[] = []
    for (const [index, line] of inputs.entries()) {
      if (line.description.trim().length === 0) {
        throw invalidInput(`Line ${index} needs a description.`, { index })
      }
      if (line.unitPrice.currency !== currency) {
        throw invalidInput(
          `Line ${index} is priced in ${line.unitPrice.currency}, the document is ${currency}.`,
          { index, lineCurrency: line.unitPrice.currency, currency },
        )
      }
      const quantity = parseQuantity(line.quantity)
      const amountMinor = divideRound(
        line.unitPrice.amount * quantity.numerator,
        quantity.denominator,
        'half-up',
      )
      let taxCode = line.taxCode?.trim() ? line.taxCode.trim() : null
      if (line.itemId !== null && line.itemId !== undefined) {
        const item = await catalogSvc().get(ctx, line.itemId)
        if (taxCode === null) taxCode = item.taxCode
      }
      let tax = Money.zero(currency)
      if (taxCode !== null) {
        const rate = await loadTaxCode(db, tenantId, taxCode)
        tax = Money.of(amountMinor, currency).mulDiv(
          toBigIntValue(rate.rate_bps),
          10000n,
          'half-up',
        )
      }
      out.push({
        description: line.description.trim(),
        itemId: line.itemId ?? null,
        quantity: line.quantity.trim(),
        unitPrice: line.unitPrice,
        amount: Money.of(amountMinor, currency),
        taxCode,
        tax,
      })
    }
    return out
  }

  async function loadTaxCode(
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    code: string,
  ): Promise<TaxCodeRow> {
    const row = await scopedTable(db, tenantId, 'tax_code')
      .select()
      .where('code', '=', code)
      .executeTakeFirst()
    if (row === undefined) {
      throw notFound(
        `Tax code ${code} does not exist for this tenant.`,
        'Create the tax code with documents.createTaxCode first.',
        { taxCode: code },
      )
    }
    if (!toBoolValue(row.active)) {
      throw invalidInput(`Tax code ${code} is inactive and cannot be used on new lines.`, {
        taxCode: code,
      })
    }
    return row
  }

  function roleAmount(
    type: DocumentType,
    role: string,
    subtotal: Money,
    tax: Money,
    total: Money,
  ): Money {
    switch (type) {
      case 'invoice':
      case 'credit_note':
        if (role === 'receivable') return total
        if (role === 'revenue') return subtotal
        if (role === 'tax') return tax
        break
      case 'bill':
        if (role === 'expense') return subtotal
        if (role === 'tax_input') return tax
        if (role === 'payable') return total
        break
      case 'receipt':
        if (role === 'cash') return total
        if (role === 'receivable') return total
        break
      default:
        break
    }
    throw invalidInput(`Role ${role} does not belong on a ${type} posting rule.`, { role, type })
  }

  async function legsOf(
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    ruleSetId: string,
  ): Promise<PostingRuleLegRow[]> {
    return scopedTable(db, tenantId, 'posting_rule_leg')
      .select()
      .where('rule_set_id', '=', ruleSetId)
      .execute()
  }

  async function resolveRule(
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    row: DocumentRow,
  ): Promise<{ set: PostingRuleSetRow; legs: PostingRuleLegRow[] }> {
    const lines = await loadLines(db, tenantId, row.id)
    const codes = [
      ...new Set(lines.map((l) => toNullableString(l.tax_code)).filter((c) => c !== null)),
    ]
    const candidates = codes.length === 1 ? [codes[0] ?? '', ''] : ['']
    for (const candidate of candidates) {
      const set = await scopedTable(db, tenantId, 'posting_rule_set')
        .select()
        .where('document_type', '=', row.type)
        .where('tax_code', '=', candidate)
        .orderBy('version', 'desc')
        .executeTakeFirst()
      if (set !== undefined) {
        return { set, legs: await legsOf(db, tenantId, set.id) }
      }
    }
    throw invalidInput(
      `No posting rule is configured for ${row.type} documents.`,
      { type: row.type },
      'Create one with documents.createPostingRule; there is no silent default.',
    )
  }

  async function postDocument(
    ctx: Ctx,
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    rawRow: DocumentRow,
  ): Promise<DocumentRow> {
    const row = await syncApproval(ctx, db, tenantId, rawRow)
    const type = row.type as DocumentType
    if (!POSTABLE_TYPES.includes(type)) {
      throw invalidInput(`A ${type} document cannot be posted to the ledger.`, { type })
    }
    if (row.status === 'pending_approval') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Document ${row.number} is pending approval and cannot be posted yet.`,
        fix: 'Decide the approval request first; posting follows approval.',
        details: { documentId: row.id },
      })
    }
    if (row.status !== 'draft' && row.status !== 'approved') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Document ${row.number} is ${row.status} and cannot be posted.`,
        fix: 'Only a draft or approved document can be posted.',
        details: { documentId: row.id, status: row.status },
      })
    }
    const currency = row.currency
    const subtotal = Money.of(toBigIntValue(row.subtotal_minor), currency)
    const tax = Money.of(toBigIntValue(row.tax_minor), currency)
    const total = Money.of(toBigIntValue(row.total_minor), currency)
    const { set, legs } = await resolveRule(db, tenantId, row)
    const ruleLines: RuleLineInput[] = []
    for (const leg of legs) {
      const amount = roleAmount(type, leg.role, subtotal, tax, total)
      if (amount.isZero()) continue
      ruleLines.push({
        accountId: leg.account_id,
        direction: leg.direction as RuleLineInput['direction'],
        amount,
      })
    }
    if (ruleLines.length === 0) {
      throw invalidInput(`Document ${row.number} produces no journal lines (zero total?).`, {
        documentId: row.id,
      })
    }
    const version = Number(toBigIntValue(set.version))
    const result = await ledger().post(ctx, {
      occurredOn: row.occurred_on,
      currency,
      rule: { id: set.id, version, lines: ruleLines },
      source: { type: 'document', id: row.id },
      idempotencyKey: `document:${row.id}:post`,
      memo: `${type} ${row.series} ${row.number}`,
    })
    const fromStatus = row.status
    const moved = await updateStatus(db, tenantId, row.id, [fromStatus], {
      status: 'posted',
      journal_id: result.journal.id,
      rule_id: set.id,
      rule_version: set.version,
    })
    if (!moved) {
      const current = await loadDocument(db, tenantId, row.id)
      if (
        current.status === 'posted' ||
        current.status === 'partially_paid' ||
        current.status === 'paid'
      ) {
        return current
      }
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Document ${row.number} changed while posting.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
        details: { documentId: row.id },
      })
    }
    await runtime.audit(ctx, {
      action: 'document.posted',
      entityType: 'document',
      entityId: row.id,
      changes: {
        status: { from: fromStatus, to: 'posted' },
        journal_id: { from: null, to: result.journal.id },
        rule_id: { from: toNullableString(row.rule_id), to: set.id },
        rule_version: { from: null, to: version },
      },
    })
    await runtime.outbox(ctx, {
      type: 'document.posted',
      payload: {
        documentId: row.id,
        type,
        series: row.series,
        number: row.number,
        journalId: result.journal.id,
        currency,
        total: total.amount.toString(),
      },
      aggregateType: 'document',
      aggregateId: row.id,
    })
    return loadDocument(db, tenantId, row.id)
  }

  interface CreateInternalInput {
    readonly type: DocumentType
    readonly input: IssueInvoiceInput
    readonly op: string
  }

  async function createInternal(
    ctx: Ctx,
    db: Kysely<DocumentsDatabase>,
    tenantId: string,
    executor: SqlExecutor,
    request: CreateInternalInput,
  ): Promise<DocumentRow> {
    const { type, input, op } = request
    if (input.idempotencyKey.trim().length === 0) {
      throw invalidInput(`${op} needs a non-empty idempotencyKey.`)
    }
    const currency = normaliseCurrency(input.currency)
    const occurredOn = input.occurredOn ?? runtime.clock.now().toISOString().slice(0, 10)
    assertDate(occurredOn, 'occurredOn')
    const series = (input.series?.trim() ? input.series.trim() : DEFAULT_SERIES[type]).toUpperCase()
    if (!SERIES_PATTERN.test(series)) {
      throw invalidInput(`Series must match ${SERIES_PATTERN.source}.`, { series })
    }

    const hash = createHash('sha256')
      .update(
        JSON.stringify({
          op,
          type,
          partyId: input.partyId,
          currency,
          occurredOn,
          series,
          lines: input.lines.map((l) => ({
            description: l.description,
            itemId: l.itemId ?? null,
            quantity: l.quantity,
            unitPrice: l.unitPrice.amount.toString(),
            unitPriceCurrency: l.unitPrice.currency,
            taxCode: l.taxCode ?? null,
          })),
        }),
        'utf8',
      )
      .digest('hex')

    const prior = await scopedTable(db, tenantId, 'document_idempotency')
      .select()
      .where('key', '=', input.idempotencyKey)
      .executeTakeFirst()
    let row: DocumentRow
    if (prior !== undefined) {
      if (prior.request_hash !== hash) {
        throw new ErpError({
          code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
          message: `Idempotency key ${input.idempotencyKey} was already used with a different payload.`,
          fix: 'Reuse the original payload with this key, or choose a new key.',
          details: { key: input.idempotencyKey },
        })
      }
      row = await loadDocument(db, tenantId, prior.document_id)
    } else {
      await partiesSvc().get(ctx, input.partyId)
      const lines = await resolveLines(ctx, db, tenantId, currency, input.lines)
      const subtotalMinor = lines.reduce((sum, l) => sum + l.amount.amount, 0n)
      const taxMinor = lines.reduce((sum, l) => sum + l.tax.amount, 0n)
      const number = await nextNumber(db, executor, tenantId, series, type)
      row = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        type,
        series,
        number,
        party_id: input.partyId,
        currency,
        status: 'draft',
        occurred_on: occurredOn,
        subtotal_minor: subtotalMinor,
        tax_minor: taxMinor,
        total_minor: subtotalMinor + taxMinor,
        paid_minor: 0n,
        journal_id: null,
        rule_id: null,
        rule_version: null,
        void_reason: null,
        created_at: runtime.clock.now().toISOString(),
      }
      await scopedTable(db, tenantId, 'document').insert(row)
      const linesTable = scopedTable(db, tenantId, 'document_line')
      for (const [index, line] of lines.entries()) {
        await linesTable.insert({
          id: newId(runtime.clock.now().getTime()),
          document_id: row.id,
          description: line.description,
          item_id: line.itemId,
          quantity: line.quantity,
          unit_price_minor: line.unitPrice.amount,
          currency,
          amount_minor: line.amount.amount,
          tax_minor: line.tax.amount,
          tax_code: line.taxCode,
          sort_order: BigInt(index),
        })
      }
      const recorded = await insertToleratingUnique(executor, runtime.dialect, async () => {
        await scopedTable(db, tenantId, 'document_idempotency').insert({
          key: input.idempotencyKey,
          request_hash: hash,
          document_id: row.id,
          created_at: runtime.clock.now().toISOString(),
        })
      })
      if (!recorded) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `A concurrent document used idempotency key ${input.idempotencyKey}.`,
          fix: 'Retry the whole transaction; the retry replays the original document.',
          retryable: true,
          details: { key: input.idempotencyKey },
        })
      }
      await runtime.audit(ctx, {
        action: 'document.created',
        entityType: 'document',
        entityId: row.id,
        changes: {
          type: { from: null, to: type },
          series: { from: null, to: series },
          number: { from: null, to: number },
          party_id: { from: null, to: input.partyId },
          currency: { from: null, to: currency },
          status: { from: null, to: 'draft' },
          subtotal_minor: { from: null, to: subtotalMinor.toString() },
          tax_minor: { from: null, to: taxMinor.toString() },
          total_minor: { from: null, to: (subtotalMinor + taxMinor).toString() },
        },
      })
      await runtime.outbox(ctx, {
        type: 'document.created',
        payload: {
          documentId: row.id,
          type,
          series,
          number,
          partyId: input.partyId,
          currency,
          total: (subtotalMinor + taxMinor).toString(),
        },
        aggregateType: 'document',
        aggregateId: row.id,
      })
    }

    if (op === 'issue') {
      const current = await syncApproval(ctx, db, tenantId, row)
      if (current.status === 'draft' || current.status === 'approved') {
        row = await postDocument(ctx, db, tenantId, current)
      } else {
        row = current
      }
    }
    return row
  }

  return {
    async issueInvoice(ctx: Ctx, input: IssueInvoiceInput): Promise<DocumentSummary> {
      assertPermission(ctx, 'documents.write')
      assertPermission(ctx, 'documents.post')
      const { db, tenantId, executor } = await dbOf(ctx)
      const row = await createInternal(ctx, db, tenantId, executor, {
        type: 'invoice',
        input,
        op: 'issue',
      })
      return summaryOf(db, tenantId, row)
    },

    async createDraft(
      ctx: Ctx,
      type: DocumentType,
      input: IssueInvoiceInput,
    ): Promise<DocumentSummary> {
      assertPermission(ctx, 'documents.write')
      if (!DOCUMENT_TYPES.includes(type)) {
        throw invalidInput(`Document type must be one of ${DOCUMENT_TYPES.join(', ')}.`, { type })
      }
      const { db, tenantId, executor } = await dbOf(ctx)
      const row = await createInternal(ctx, db, tenantId, executor, {
        type,
        input,
        op: `create:${type}`,
      })
      return summaryOf(db, tenantId, row)
    },

    async submitForApproval(ctx: Ctx, documentId: string): Promise<DocumentSummary> {
      assertPermission(ctx, 'documents.submit')
      const { db, tenantId } = await dbOf(ctx)
      let row = await loadDocument(db, tenantId, documentId)
      row = await syncApproval(ctx, db, tenantId, row)
      const latest = await approvalsSvc().findForEntity(ctx, 'document', documentId)
      const canSubmit =
        row.status === 'draft' ||
        (row.status === 'pending_approval' && latest !== null && latest.status === 'rejected')
      if (!canSubmit) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Document ${row.number} is ${row.status} and cannot be submitted for approval.`,
          fix: 'Only a draft (or a rejected resubmission) can be submitted.',
          details: { documentId, status: row.status },
        })
      }
      const total = Money.of(toBigIntValue(row.total_minor), row.currency)
      const request = await approvalsSvc().request(ctx, 'document', documentId, total)
      const next: DocumentStatus = request.status === 'approved' ? 'approved' : 'pending_approval'
      const moved = await updateStatus(db, tenantId, documentId, [row.status], {
        status: next,
      })
      if (!moved) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `Document ${row.number} changed while submitting.`,
          fix: 'Retry the whole transaction.',
          retryable: true,
          details: { documentId },
        })
      }
      await runtime.audit(ctx, {
        action: 'document.submitted',
        entityType: 'document',
        entityId: documentId,
        changes: {
          status: { from: row.status, to: next },
          approval_request_id: { from: null, to: request.id },
        },
      })
      return summaryOf(db, tenantId, await loadDocument(db, tenantId, documentId))
    },

    async post(ctx: Ctx, documentId: string): Promise<DocumentSummary> {
      assertPermission(ctx, 'documents.post')
      const { db, tenantId } = await dbOf(ctx)
      const row = await loadDocument(db, tenantId, documentId)
      const posted = await postDocument(ctx, db, tenantId, row)
      return summaryOf(db, tenantId, posted)
    },

    async void(ctx: Ctx, documentId: string, reason: string): Promise<DocumentSummary> {
      assertPermission(ctx, 'documents.void')
      if (reason.trim().length === 0) {
        throw invalidInput('Voiding a document needs a reason.')
      }
      const { db, tenantId } = await dbOf(ctx)
      let row = await loadDocument(db, tenantId, documentId)
      row = await syncApproval(ctx, db, tenantId, row)
      if (row.status === 'void') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Document ${row.number} is already void.`,
          fix: 'A void document cannot be voided again.',
          details: { documentId },
        })
      }
      if (toBigIntValue(row.paid_minor) > 0n) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Document ${row.number} has allocated payments and cannot be voided.`,
          fix: 'Unallocate its payments first, then void.',
          details: { documentId },
        })
      }
      const fromStatus = row.status
      if (row.journal_id !== null && (row.status === 'posted' || row.status === 'partially_paid')) {
        await ledger().reverse(ctx, row.journal_id, {
          idempotencyKey: `document:${documentId}:void`,
        })
      }
      const moved = await updateStatus(db, tenantId, documentId, [fromStatus], {
        status: 'void',
        void_reason: reason.trim(),
      })
      if (!moved) {
        const current = await loadDocument(db, tenantId, documentId)
        if (current.status === 'void') return summaryOf(db, tenantId, current)
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `Document ${row.number} changed while voiding.`,
          fix: 'Retry the whole transaction.',
          retryable: true,
          details: { documentId },
        })
      }
      await runtime.audit(ctx, {
        action: 'document.voided',
        entityType: 'document',
        entityId: documentId,
        changes: {
          status: { from: fromStatus, to: 'void' },
          void_reason: { from: null, to: reason.trim() },
        },
      })
      await runtime.outbox(ctx, {
        type: 'document.voided',
        payload: { documentId, type: row.type, number: row.number, reason: reason.trim() },
        aggregateType: 'document',
        aggregateId: documentId,
      })
      return summaryOf(db, tenantId, await loadDocument(db, tenantId, documentId))
    },

    async get(ctx: Ctx, documentId: string): Promise<DocumentSummary> {
      assertPermission(ctx, 'documents.read')
      const { db, tenantId } = await dbOf(ctx)
      const row = await loadDocument(db, tenantId, documentId)
      const synced = await syncApproval(ctx, db, tenantId, row)
      return summaryOf(db, tenantId, synced)
    },

    async createTaxCode(ctx: Ctx, input: CreateTaxCodeInput): Promise<TaxCode> {
      assertPermission(ctx, 'documents.write')
      const code = input.code.trim().toUpperCase()
      if (!TAX_CODE_PATTERN.test(code)) {
        throw invalidInput(`Tax code must match ${TAX_CODE_PATTERN.source}.`, { code: input.code })
      }
      if (input.name.trim().length === 0) {
        throw invalidInput('A tax code needs a name.')
      }
      if (!Number.isInteger(input.rateBps) || input.rateBps < 0) {
        throw invalidInput(
          `Tax rate must be a non-negative integer of basis points, received ${input.rateBps}.`,
        )
      }
      const { db, tenantId } = await dbOf(ctx)
      const row: TaxCodeRow = {
        tenant_id: tenantId,
        code,
        name: input.name.trim(),
        rate_bps: BigInt(input.rateBps),
        active: true,
      }
      try {
        await scopedTable(db, tenantId, 'tax_code').insert(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ErpError({
            code: knownErrorCodes.CONFLICT,
            message: `Tax code ${code} already exists for this tenant.`,
            fix: 'Pick a different code, or use the existing tax code.',
            details: { code },
          })
        }
        throw error
      }
      await runtime.audit(ctx, {
        action: 'tax_code.created',
        entityType: 'tax_code',
        entityId: code,
        changes: {
          name: { from: null, to: row.name },
          rate_bps: { from: null, to: row.rate_bps.toString() },
        },
      })
      return { code, name: row.name, rateBps: input.rateBps, active: true }
    },

    async listTaxCodes(ctx: Ctx): Promise<readonly TaxCode[]> {
      assertPermission(ctx, 'documents.read')
      const { db, tenantId } = await dbOf(ctx)
      const rows = await scopedTable(db, tenantId, 'tax_code')
        .select()
        .orderBy('code', 'asc')
        .execute()
      return rows.map((row) => ({
        code: row.code,
        name: row.name,
        rateBps: Number(toBigIntValue(row.rate_bps)),
        active: toBoolValue(row.active),
      }))
    },

    async createPostingRule(ctx: Ctx, input: CreatePostingRuleInput): Promise<PostingRuleSet> {
      assertPermission(ctx, 'documents.write')
      if (!DOCUMENT_TYPES.includes(input.documentType)) {
        throw invalidInput(`Document type must be one of ${DOCUMENT_TYPES.join(', ')}.`, {
          type: input.documentType,
        })
      }
      if (!POSTABLE_TYPES.includes(input.documentType)) {
        throw invalidInput(
          `A ${input.documentType} document has no posting rule; it never posts.`,
          {
            type: input.documentType,
          },
        )
      }
      if (input.legs.length === 0) {
        throw invalidInput('A posting rule needs at least one leg.')
      }
      const allowed = TYPE_ROLES[input.documentType]
      const seenRoles = new Set<string>()
      for (const leg of input.legs) {
        if (!allowed.includes(leg.role)) {
          throw invalidInput(
            `Role ${leg.role} is not valid for ${input.documentType} (allowed: ${allowed.join(', ')}).`,
            { role: leg.role },
          )
        }
        if (seenRoles.has(leg.role)) {
          throw invalidInput(`Role ${leg.role} appears twice in the rule.`, { role: leg.role })
        }
        seenRoles.add(leg.role)
        if (leg.accountId.trim().length === 0) {
          throw invalidInput(`Role ${leg.role} needs an account id.`)
        }
        if (leg.direction !== 'debit' && leg.direction !== 'credit') {
          throw invalidInput(`Role ${leg.role} direction must be debit or credit.`)
        }
      }
      const taxCode = input.taxCode?.trim() ? input.taxCode.trim().toUpperCase() : ''
      const { db, tenantId } = await dbOf(ctx)
      if (taxCode !== '') await loadTaxCode(db, tenantId, taxCode)
      let version = input.version
      if (version === undefined) {
        const top = await scopedTable(db, tenantId, 'posting_rule_set')
          .select()
          .where('document_type', '=', input.documentType)
          .where('tax_code', '=', taxCode)
          .orderBy('version', 'desc')
          .executeTakeFirst()
        version = top === undefined ? 1 : Number(toBigIntValue(top.version)) + 1
      }
      if (!Number.isInteger(version) || version < 1) {
        throw invalidInput(`Posting rule version must be a positive integer, received ${version}.`)
      }
      const setRow: PostingRuleSetRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        document_type: input.documentType,
        tax_code: taxCode,
        version: BigInt(version),
        created_at: runtime.clock.now().toISOString(),
      }
      try {
        await scopedTable(db, tenantId, 'posting_rule_set').insert(setRow)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ErpError({
            code: knownErrorCodes.CONFLICT,
            message: `Posting rule ${input.documentType}/${taxCode || 'default'} v${version} already exists.`,
            fix: 'Create the next version instead of reusing one.',
            details: { type: input.documentType, taxCode: taxCode || null, version },
          })
        }
        throw error
      }
      for (const leg of input.legs) {
        await scopedTable(db, tenantId, 'posting_rule_leg').insert({
          id: newId(runtime.clock.now().getTime()),
          rule_set_id: setRow.id,
          role: leg.role,
          account_id: leg.accountId,
          direction: leg.direction,
        })
      }
      await runtime.audit(ctx, {
        action: 'posting_rule.created',
        entityType: 'posting_rule_set',
        entityId: setRow.id,
        changes: {
          document_type: { from: null, to: input.documentType },
          tax_code: { from: null, to: taxCode || null },
          version: { from: null, to: version },
          legs: { from: null, to: input.legs.map((l) => `${l.role}:${l.direction}`).join(',') },
        },
      })
      return {
        id: setRow.id,
        documentType: input.documentType,
        taxCode: taxCode === '' ? null : taxCode,
        version,
        legs: input.legs,
      }
    },

    async applyAllocation(ctx: Ctx, documentId: string, delta: Money): Promise<DocumentSummary> {
      assertPermission(ctx, 'documents.write')
      const { db, tenantId } = await dbOf(ctx)
      // Row-lock before the read-modify-write of paid_minor: concurrent
      // allocations against one document must serialise, or one is lost.
      await exclusiveLock(
        scopedTable(db, tenantId, 'document').select().where('id', '=', documentId),
        engine,
      ).executeTakeFirst()
      const row = await loadDocument(db, tenantId, documentId)
      if (row.currency !== delta.currency) {
        throw invalidInput(`Allocation is ${delta.currency}, the document is ${row.currency}.`, {
          documentId,
          expected: row.currency,
          received: delta.currency,
        })
      }
      if (row.status !== 'posted' && row.status !== 'partially_paid' && row.status !== 'paid') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Document ${row.number} is ${row.status}; allocations apply to posted documents.`,
          fix: 'Post the document before allocating payments against it.',
          details: { documentId, status: row.status },
        })
      }
      const total = toBigIntValue(row.total_minor)
      const paid = toBigIntValue(row.paid_minor)
      const nextPaid = paid + delta.amount
      if (nextPaid < 0n) {
        throw invalidInput(
          `Unallocating ${delta.amount < 0n ? (-delta.amount).toString() : delta.amount.toString()} would overdraw document ${row.number}.`,
          {
            documentId,
          },
        )
      }
      const nextStatus: DocumentStatus =
        nextPaid === 0n ? 'posted' : nextPaid < total ? 'partially_paid' : 'paid'
      await scopedTable(db, tenantId, 'document')
        .update()
        .set({ paid_minor: nextPaid, status: nextStatus })
        .where('id', '=', documentId)
        .execute()
      await runtime.audit(ctx, {
        action: 'document.payment_allocated',
        entityType: 'document',
        entityId: documentId,
        changes: {
          paid_minor: { from: paid.toString(), to: nextPaid.toString() },
          status: { from: row.status, to: nextStatus },
          delta_minor: { from: null, to: delta.amount.toString() },
        },
      })
      if (nextStatus === 'paid' && row.status !== 'paid') {
        await runtime.outbox(ctx, {
          type: 'document.paid',
          payload: { documentId, total: total.toString(), currency: row.currency },
          aggregateType: 'document',
          aggregateId: documentId,
        })
      }
      return summaryOf(db, tenantId, await loadDocument(db, tenantId, documentId))
    },

    async allocationAccount(ctx: Ctx, documentId: string): Promise<string> {
      assertPermission(ctx, 'documents.read')
      const { db, tenantId } = await dbOf(ctx)
      const row = await loadDocument(db, tenantId, documentId)
      const ruleId = toNullableString(row.rule_id)
      if (ruleId === null) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Document ${row.number} has not been posted, so it has no settlement account.`,
          fix: 'Post the document before allocating payments against it.',
          details: { documentId },
        })
      }
      const role = row.type === 'bill' ? 'payable' : 'receivable'
      const legs = await legsOf(db, tenantId, ruleId)
      const leg = legs.find((l) => l.role === role)
      if (leg === undefined) {
        throw invalidInput(
          `The posting rule for document ${row.number} has no ${role} leg to settle against.`,
          { documentId, role },
        )
      }
      return leg.account_id
    },
  }
}

export function documents(): ModuleManifest<{
  documents: (runtime: ModuleRuntime) => DocumentService
}> {
  return defineModule({
    id: 'documents',
    version: '0.1.0',
    dependsOn: ['ledger', 'parties', 'approvals', 'catalog'],
    tables: documentsTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: documentsTables.flatMap((def) => tableMigrations(def)),
    services: { documents: createDocumentsService },
    emits: ['document.created', 'document.posted', 'document.voided', 'document.paid'],
    listensTo: [],
    permissions: [
      'documents.read',
      'documents.write',
      'documents.submit',
      'documents.post',
      'documents.void',
      'documents.approve',
    ],
  })
}
