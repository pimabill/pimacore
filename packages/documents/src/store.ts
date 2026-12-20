import {
  type Ctx,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleRuntime,
  Money,
  type SqlExecutor,
} from '@pimacore/core'
import {
  type Engine,
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  isUniqueViolation,
  type Kysely,
  kyselyFor,
  scopedTable,
  toBigIntValue,
  toBoolValue,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import type {
  DocumentFiscal,
  DocumentLine,
  DocumentStatus,
  DocumentSummary,
  DocumentType,
  FiscalStatus,
  ListDocumentsFilter,
  PostableDocumentType,
  PostingRuleLeg,
  PostingRuleSet,
  TaxCode,
} from './types'

/** Typed access to the document tables for one tenant. Not part of the public API. */

export interface DocumentRow {
  tenant_id: string
  id: string
  type: string
  series: string
  number: string | null
  party_id: string
  currency: string
  status: string
  occurred_on: string
  due_on: string | null
  subtotal_minor: bigint
  tax_minor: bigint
  total_minor: bigint
  paid_minor: bigint
  journal_id: string | null
  rule_id: string | null
  rule_version: bigint | null
  void_reason: string | null
  metadata_json: string | null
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
  account_id: string | null
  lot: string | null
  expires_on: string | null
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

export interface DocumentFiscalRow {
  tenant_id: string
  document_id: string
  authority: string
  status: string
  fiscal_number: string | null
  verification_code: string | null
  qr_payload: string | null
  device_id: string | null
  signed_at: string | null
  error_code: string | null
  error_message: string | null
  updated_at: string
}

export interface DocumentsDatabase {
  document: DocumentRow
  document_fiscal: DocumentFiscalRow
  document_line: DocumentLineRow
  document_idempotency: DocumentIdempotencyRow
  posting_rule_set: PostingRuleSetRow
  posting_rule_leg: PostingRuleLegRow
  tax_code: TaxCodeRow
}

const iso = (value: string): string => toNullableIso(value) ?? value

export function rowToLine(row: DocumentLineRow): DocumentLine {
  return {
    description: row.description,
    itemId: toNullableString(row.item_id),
    quantity: row.quantity,
    unitPrice: Money.of(toBigIntValue(row.unit_price_minor), row.currency),
    amount: Money.of(toBigIntValue(row.amount_minor), row.currency),
    tax: Money.of(toBigIntValue(row.tax_minor), row.currency),
    taxCode: toNullableString(row.tax_code),
    accountId: toNullableString(row.account_id),
    lot: toNullableString(row.lot),
    expiresOn: toNullableString(row.expires_on),
  }
}

export function rowToFiscal(row: DocumentFiscalRow): DocumentFiscal {
  return {
    authority: row.authority,
    status: row.status as FiscalStatus,
    fiscalNumber: toNullableString(row.fiscal_number),
    verificationCode: toNullableString(row.verification_code),
    qrPayload: toNullableString(row.qr_payload),
    deviceId: toNullableString(row.device_id),
    signedAt: toNullableIso(row.signed_at),
    errorCode: toNullableString(row.error_code),
    errorMessage: toNullableString(row.error_message),
    updatedAt: iso(row.updated_at),
  }
}

export function rowToSummary(
  row: DocumentRow,
  lines: readonly DocumentLineRow[],
  fiscal: readonly DocumentFiscalRow[] = [],
): DocumentSummary {
  const currency = row.currency
  const total = Money.of(toBigIntValue(row.total_minor), currency)
  const paid = Money.of(toBigIntValue(row.paid_minor), currency)
  const metadata = toNullableString(row.metadata_json)
  return {
    id: row.id,
    type: row.type as DocumentType,
    series: row.series,
    number: toNullableString(row.number),
    partyId: row.party_id,
    currency,
    status: row.status as DocumentStatus,
    occurredOn: row.occurred_on,
    dueOn: toNullableString(row.due_on),
    subtotal: Money.of(toBigIntValue(row.subtotal_minor), currency),
    tax: Money.of(toBigIntValue(row.tax_minor), currency),
    total,
    paid,
    outstanding: total.minus(paid),
    journalId: toNullableString(row.journal_id),
    voidReason: toNullableString(row.void_reason),
    metadata: metadata === null ? {} : (JSON.parse(metadata) as Record<string, unknown>),
    lines: lines.map(rowToLine),
    fiscal: fiscal.map(rowToFiscal),
    createdAt: iso(row.created_at),
  }
}

export function rowToTaxCode(row: TaxCodeRow): TaxCode {
  return {
    code: row.code,
    name: row.name,
    rateBps: Number(toBigIntValue(row.rate_bps)),
    active: toBoolValue(row.active),
  }
}

export function rowToRuleSet(
  set: PostingRuleSetRow,
  legs: readonly PostingRuleLegRow[],
): PostingRuleSet {
  return {
    id: set.id,
    documentType: set.document_type as PostableDocumentType,
    taxCode: set.tax_code === '' ? null : set.tax_code,
    version: Number(toBigIntValue(set.version)),
    legs: legs.map(
      (leg): PostingRuleLeg => ({
        role: leg.role,
        accountId: leg.account_id,
        direction: leg.direction as PostingRuleLeg['direction'],
      }),
    ),
  }
}

/** A label for messages: the number once it has one, else the id. */
export function documentLabel(row: DocumentRow): string {
  return row.number === null ? row.id : `${row.series}-${row.number}`
}

export class DocumentsStore {
  readonly engine: Engine

  constructor(
    readonly db: Kysely<DocumentsDatabase>,
    readonly tenantId: string,
    readonly executor: SqlExecutor,
    readonly runtime: ModuleRuntime,
  ) {
    this.engine = engineForKind(runtime.dialect)
  }

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<DocumentsStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new DocumentsStore(
      kyselyFor<DocumentsDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
      scoped.executor,
      runtime,
    )
  }

  table<T extends keyof DocumentsDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  /** Load a document; `lock` row-locks it for a status or paid change. */
  async document(documentId: string, lock = false): Promise<DocumentRow> {
    const query = this.table('document').select().where('id', '=', documentId)
    const row = await (lock ? exclusiveLock(query, this.engine) : query).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Document ${documentId} does not exist for this tenant.`,
        fix: 'Create the document first, or correct the document id.',
        details: { documentId },
      })
    }
    return row
  }

  /** Row-lock several documents in id order, as the lock order requires. */
  async lockDocuments(documentIds: readonly string[]): Promise<Map<string, DocumentRow>> {
    const out = new Map<string, DocumentRow>()
    for (const id of [...new Set(documentIds)].sort()) out.set(id, await this.document(id, true))
    return out
  }

  /** Posted documents of a type with money still outstanding, dated on or before `asOf`. */
  async openDocuments(type: string, asOf: string, currency?: string): Promise<DocumentRow[]> {
    let query = this.table('document')
      .select()
      .where('type', '=', type)
      .where('status', 'in', ['posted', 'partially_paid'])
      .where('occurred_on', '<=', asOf)
    if (currency !== undefined) query = query.where('currency', '=', currency)
    return query.execute()
  }

  async lines(documentId: string): Promise<DocumentLineRow[]> {
    return this.table('document_line')
      .select()
      .where('document_id', '=', documentId)
      .orderBy('sort_order', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  /** A document's fiscal records, by authority. */
  async fiscalRows(documentId: string): Promise<DocumentFiscalRow[]> {
    return this.table('document_fiscal')
      .select()
      .where('document_id', '=', documentId)
      .orderBy('authority', 'asc')
      .execute()
  }

  async summary(row: DocumentRow): Promise<DocumentSummary> {
    return rowToSummary(row, await this.lines(row.id), await this.fiscalRows(row.id))
  }

  async list(
    filter: ListDocumentsFilter & { limit: number; offset: number },
  ): Promise<DocumentSummary[]> {
    let query = this.table('document')
      .select()
      .orderBy('occurred_on', 'desc')
      .orderBy('id', 'desc')
      .limit(filter.limit)
      .offset(filter.offset)
    if (filter.type !== undefined) query = query.where('type', '=', filter.type)
    if (filter.status !== undefined) query = query.where('status', '=', filter.status)
    if (filter.partyId !== undefined) query = query.where('party_id', '=', filter.partyId)
    const rows = await query.execute()
    if (rows.length === 0) return []
    const lines = await this.table('document_line')
      .select()
      .where(
        'document_id',
        'in',
        rows.map((row) => row.id),
      )
      .orderBy('sort_order', 'asc')
      .orderBy('id', 'asc')
      .execute()
    const byDocument = new Map<string, DocumentLineRow[]>()
    for (const line of lines) {
      const list = byDocument.get(line.document_id) ?? []
      list.push(line)
      byDocument.set(line.document_id, list)
    }
    const fiscal = await this.table('document_fiscal')
      .select()
      .where(
        'document_id',
        'in',
        rows.map((row) => row.id),
      )
      .orderBy('authority', 'asc')
      .execute()
    const fiscalByDocument = new Map<string, DocumentFiscalRow[]>()
    for (const record of fiscal) {
      const list = fiscalByDocument.get(record.document_id) ?? []
      list.push(record)
      fiscalByDocument.set(record.document_id, list)
    }
    return rows.map((row) =>
      rowToSummary(row, byDocument.get(row.id) ?? [], fiscalByDocument.get(row.id) ?? []),
    )
  }

  /**
   * Apply a patch only if the document is still in `from`. Callers hold
   * the row lock, so a miss means a bug or an unlocked writer: retryable.
   */
  async transition(row: DocumentRow, patch: Partial<DocumentRow>): Promise<DocumentRow> {
    const updated = await this.table('document')
      .update()
      .set(patch)
      .where('id', '=', row.id)
      .where('status', '=', row.status)
      .execute()
    if (updated[0] === undefined || updated[0].numUpdatedRows === 0n) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Document ${row.id} changed while it was being updated.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
        details: { documentId: row.id },
      })
    }
    return { ...row, ...patch }
  }

  async priorRequest(key: string): Promise<DocumentIdempotencyRow | undefined> {
    return this.table('document_idempotency').select().where('key', '=', key).executeTakeFirst()
  }

  async recordRequest(key: string, hash: string, documentId: string, now: string): Promise<void> {
    const recorded = await insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('document_idempotency').insert({
        key,
        request_hash: hash,
        document_id: documentId,
        created_at: now,
      })
    })
    if (!recorded) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `A concurrent document used idempotency key ${key}.`,
        fix: 'Retry the whole transaction; the retry replays the original document.',
        retryable: true,
        details: { key },
      })
    }
  }

  async taxCode(code: string): Promise<TaxCodeRow> {
    const row = await this.table('tax_code').select().where('code', '=', code).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Tax code ${code} does not exist for this tenant.`,
        fix: 'Create the tax code with documents.tax_code.create first.',
        details: { taxCode: code },
      })
    }
    if (!toBoolValue(row.active)) {
      throw invalidInput(`Tax code ${code} is inactive and cannot be used on new lines.`, {
        taxCode: code,
      })
    }
    return row
  }

  async taxCodes(): Promise<TaxCodeRow[]> {
    return this.table('tax_code').select().orderBy('code', 'asc').execute()
  }

  /** Insert, turning a unique violation into a CONFLICT with this message and fix. */
  async insertUnique(
    insert: () => Promise<unknown>,
    conflict: { message: string; fix: string; details: Record<string, unknown> },
  ): Promise<void> {
    try {
      await insert()
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ErpError({ code: knownErrorCodes.CONFLICT, ...conflict })
      }
      throw error
    }
  }

  async legs(ruleSetId: string): Promise<PostingRuleLegRow[]> {
    return this.table('posting_rule_leg')
      .select()
      .where('rule_set_id', '=', ruleSetId)
      .orderBy('role')
      .execute()
  }

  async latestRuleSet(type: string, taxCode: string): Promise<PostingRuleSetRow | undefined> {
    return this.table('posting_rule_set')
      .select()
      .where('document_type', '=', type)
      .where('tax_code', '=', taxCode)
      .orderBy('version', 'desc')
      .executeTakeFirst()
  }

  async ruleSets(type: string | undefined): Promise<PostingRuleSet[]> {
    let query = this.table('posting_rule_set')
      .select()
      .orderBy('document_type', 'asc')
      .orderBy('tax_code', 'asc')
      .orderBy('version', 'desc')
    if (type !== undefined) query = query.where('document_type', '=', type)
    const sets = await query.execute()
    const out: PostingRuleSet[] = []
    for (const set of sets) out.push(rowToRuleSet(set, await this.legs(set.id)))
    return out
  }

  /**
   * The rule a document posts with: the latest version for its single tax
   * code if every taxed line shares one, else the type's default rule.
   */
  async ruleFor(row: DocumentRow): Promise<{ set: PostingRuleSetRow; legs: PostingRuleLegRow[] }> {
    const lines = await this.lines(row.id)
    const codes = [
      ...new Set(lines.map((l) => toNullableString(l.tax_code)).filter((c) => c !== null)),
    ]
    const candidates = codes.length === 1 ? [codes[0] ?? '', ''] : ['']
    for (const candidate of candidates) {
      const set = await this.latestRuleSet(row.type, candidate)
      if (set !== undefined) return { set, legs: await this.legs(set.id) }
    }
    throw invalidInput(
      `No posting rule is configured for ${row.type} documents.`,
      { type: row.type },
      'Create one with documents.posting_rule.create; there is no silent default.',
    )
  }

  /** Line totals per document, for verification. */
  async lineTotals(): Promise<Map<string, { amount: bigint; tax: bigint }>> {
    const rows = await this.db
      .selectFrom('document_line')
      .select((eb) => [
        'document_id',
        eb.fn.sum<string | number | bigint>('amount_minor').as('amount'),
        eb.fn.sum<string | number | bigint>('tax_minor').as('tax'),
      ])
      .where('tenant_id', '=', this.tenantId)
      .groupBy('document_id')
      .execute()
    return new Map(
      rows.map((row) => [
        row.document_id,
        { amount: toBigIntValue(row.amount), tax: toBigIntValue(row.tax) },
      ]),
    )
  }

  async allDocuments(): Promise<DocumentRow[]> {
    return this.table('document').select().orderBy('id', 'asc').execute()
  }
}
