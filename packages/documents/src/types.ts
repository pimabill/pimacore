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
}

export interface CreateDocumentInput {
  readonly partyId: string
  readonly currency: string
  /** Defaults to today. */
  readonly occurredOn?: string
  readonly idempotencyKey: string
  /** Defaults per type: INV, BILL, CN, RCPT, QUOTE, ORD. */
  readonly series?: string
  readonly lines: readonly DocumentLineInput[]
  /** Host extension data, stored and returned with the document. Never used for ledger semantics. */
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
