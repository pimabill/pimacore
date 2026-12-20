import type { Money } from '@pimacore/core'

export type DocumentType = 'quote' | 'order' | 'invoice' | 'bill' | 'credit_note' | 'receipt'

/** Document types that post to the ledger. */
export type PostableDocumentType = 'invoice' | 'bill' | 'credit_note' | 'receipt'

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
  /**
   * Post this line's amount to this account instead of the posting rule's
   * revenue (invoice, credit note) or expense (bill) account. Not on receipts.
   */
  readonly accountId?: string | null
  /**
   * Bills only: the lot the received stock goes into, for an item tracked by
   * lot. Needed for such an item, and refused for any other.
   */
  readonly lot?: string | null
  /** Bills only: the lot's last day of use, needed with `lot` for an item tracked with expiry. */
  readonly expiresOn?: string | null
}

export interface CreateDocumentInput {
  readonly partyId: string
  readonly currency: string
  /** Defaults to today. */
  readonly occurredOn?: string
  /** When payment is due, on or after `occurredOn`. Omit for due on the document date. */
  readonly dueOn?: string
  readonly idempotencyKey: string
  /** Defaults per type: INV, BILL, CN, RCPT, QUOTE, ORD. */
  readonly series?: string
  readonly lines: readonly DocumentLineInput[]
  /** Host extension data, stored and returned with the document. Never used for ledger semantics. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Changes to a draft. Fields left out keep their value. */
export interface UpdateDraftInput {
  readonly partyId?: string
  readonly occurredOn?: string
  /** Null makes it due on its date. */
  readonly dueOn?: string | null
  /** Replaces every line; the totals are recomputed. */
  readonly lines?: readonly DocumentLineInput[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface DocumentLine {
  readonly description: string
  readonly itemId: string | null
  readonly quantity: string
  readonly unitPrice: Money
  readonly amount: Money
  readonly tax: Money
  readonly taxCode: string | null
  /** The account this line posts to in place of the rule's; null uses the rule's. */
  readonly accountId: string | null
  /** The lot a bill line's stock is received into; null when it names none. */
  readonly lot: string | null
  /** The lot's last day of use; null when the line gives none. */
  readonly expiresOn: string | null
}

export type FiscalStatus = 'pending' | 'signed' | 'failed'

/** What a fiscal authority answered for a document, as the host recorded it. */
export interface DocumentFiscal {
  readonly authority: string
  readonly status: FiscalStatus
  readonly fiscalNumber: string | null
  readonly verificationCode: string | null
  readonly qrPayload: string | null
  readonly deviceId: string | null
  /** When the authority signed the document (ISO 8601); null until it is signed. */
  readonly signedAt: string | null
  readonly errorCode: string | null
  readonly errorMessage: string | null
  readonly updatedAt: string
}

/** One authority's answer for a document. Fields left out are stored as null. */
export interface RecordFiscalResultInput {
  readonly documentId: string
  /** Who signs the document, as the host names it. One record per document and authority. */
  readonly authority: string
  readonly status: FiscalStatus
  /** Required when `status` is signed. */
  readonly fiscalNumber?: string
  readonly verificationCode?: string
  readonly qrPayload?: string
  readonly deviceId?: string
  /** ISO 8601; defaults to now when signed. */
  readonly signedAt?: string
  /** Required when `status` is failed. */
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface DocumentSummary {
  readonly id: string
  readonly type: DocumentType
  readonly series: string
  /** Null for a draft in a gapless series until it is posted. */
  readonly number: string | null
  readonly partyId: string
  readonly currency: string
  readonly status: DocumentStatus
  readonly occurredOn: string
  /** When payment is due; null means on `occurredOn`. */
  readonly dueOn: string | null
  readonly subtotal: Money
  readonly tax: Money
  readonly total: Money
  /** Settled by payment allocations so far. */
  readonly paid: Money
  /** `total - paid`. */
  readonly outstanding: Money
  readonly journalId: string | null
  readonly voidReason: string | null
  readonly metadata: Readonly<Record<string, unknown>>
  readonly lines: readonly DocumentLine[]
  /** Fiscal records by authority; empty for a document no host has recorded a result for. */
  readonly fiscal: readonly DocumentFiscal[]
  readonly createdAt: string
}

export interface ListDocumentsFilter {
  readonly type?: DocumentType
  readonly status?: DocumentStatus
  readonly partyId?: string
  readonly limit?: number
  readonly offset?: number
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
  readonly documentType: PostableDocumentType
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
  readonly documentType: PostableDocumentType
  readonly taxCode?: string | null
  readonly version?: number
  readonly legs: readonly PostingRuleLeg[]
}

/** The result of applying a payment allocation to a document. */
export interface AppliedAllocation {
  readonly document: DocumentSummary
  /** The account the allocation clears: receivable for invoices, payable for bills. */
  readonly settlementAccountId: string
}

export interface DocumentIssue {
  readonly kind:
    | 'totals_mismatch'
    | 'status_mismatch'
    | 'journal_missing'
    | 'journal_unexpected'
    | 'number_missing'
  readonly documentId: string
  readonly message: string
}

export interface DocumentsVerifyResult {
  readonly valid: boolean
  readonly documentsChecked: number
  readonly issues: readonly DocumentIssue[]
}

/** Receivables age open invoices; payables age open bills. */
export type AgingKind = 'receivable' | 'payable'

export interface AgingInput {
  readonly kind: AgingKind
  /** The day ages are counted to. Defaults to today. */
  readonly asOf?: string
  /** Only documents in this currency. */
  readonly currency?: string
  /** Upper bounds, in days overdue, of each bucket after "current". Default `[30, 60, 90]`. */
  readonly buckets?: readonly number[]
}

export interface AgingBucket {
  /** `current`, `1-30`, …, `over 90`. */
  readonly label: string
  /** Null for the open-ended low end ("current" is everything not yet overdue). */
  readonly minDaysOverdue: number | null
  /** Null for the open-ended high end. */
  readonly maxDaysOverdue: number | null
}

export interface AgingRow {
  readonly partyId: string
  /** Null when the party module no longer knows the party. */
  readonly partyName: string | null
  readonly currency: string
  /** Outstanding minor units per bucket, as strings, in `buckets` order. */
  readonly amounts: readonly string[]
  readonly total: string
  /** How many open documents the row covers. */
  readonly documents: number
}

export interface AgingTotal {
  readonly currency: string
  readonly amounts: readonly string[]
  readonly total: string
}

/**
 * Open balances by party and how long they are overdue. Balances are the
 * documents' current outstanding amounts; `asOf` sets the day ages are
 * counted to, and leaves out documents dated after it.
 */
export interface AgingReport {
  readonly kind: AgingKind
  readonly asOf: string
  readonly buckets: readonly AgingBucket[]
  /** One row per party and currency, sorted by party name. */
  readonly rows: readonly AgingRow[]
  /** One total per currency. */
  readonly totals: readonly AgingTotal[]
}
