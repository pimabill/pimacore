import { createHash } from 'node:crypto'
import { divideRound, ErpError, invalidInput, knownErrorCodes, type Money } from '@pimacore/core'
import type { DocumentStatus, DocumentType, PostableDocumentType } from './types'

export const DOCUMENT_TYPES = [
  'quote',
  'order',
  'invoice',
  'bill',
  'credit_note',
  'receipt',
] as const
export const POSTABLE_TYPES = ['invoice', 'bill', 'credit_note', 'receipt'] as const
export const DOCUMENT_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'posted',
  'partially_paid',
  'paid',
  'void',
] as const

/** The entity type documents use for approval rules and requests. */
export const APPROVAL_ENTITY = 'document'

export function isPostable(type: DocumentType): type is PostableDocumentType {
  return (POSTABLE_TYPES as readonly string[]).includes(type)
}

/** Roles a posting rule may use per document type; amounts come from the document totals. */
export const TYPE_ROLES: Readonly<Record<PostableDocumentType, readonly string[]>> = {
  invoice: ['receivable', 'revenue', 'tax'],
  bill: ['expense', 'tax_input', 'payable'],
  credit_note: ['receivable', 'revenue', 'tax'],
  receipt: ['cash', 'receivable'],
}

export const DEFAULT_SERIES: Readonly<Record<DocumentType, string>> = {
  quote: 'QUOTE',
  order: 'ORD',
  invoice: 'INV',
  bill: 'BILL',
  credit_note: 'CN',
  receipt: 'RCPT',
}

/**
 * Every status change a document may make. Anything else is refused, so
 * no code path can, say, post a voided document or approve a posted one.
 *
 * - draft → pending_approval (submitted), approved (submitted below the
 *   threshold), posted, void
 * - pending_approval → approved, draft (rejected), void (request cancelled)
 * - approved → posted, void
 * - posted ⇄ partially_paid ⇄ paid as payments are allocated and released;
 *   posted → void reverses the journal
 * - void is final
 */
export const TRANSITIONS: Readonly<Record<DocumentStatus, readonly DocumentStatus[]>> = {
  draft: ['pending_approval', 'approved', 'posted', 'void'],
  pending_approval: ['approved', 'draft', 'void'],
  approved: ['posted', 'void'],
  posted: ['partially_paid', 'paid', 'void'],
  partially_paid: ['posted', 'paid'],
  paid: ['posted', 'partially_paid'],
  void: [],
}

export function canTransition(from: DocumentStatus, to: DocumentStatus): boolean {
  return TRANSITIONS[from].includes(to)
}

const ACTION_FIX: Readonly<Record<DocumentStatus, string>> = {
  draft: 'Create a new document, or move this one through submit, approve and post.',
  pending_approval: 'Decide the approval first with documents.document.approve.',
  approved: 'Post or void the approved document.',
  posted: 'A posted document changes only through payment allocations or a void.',
  partially_paid: 'Unallocate its payments first.',
  paid: 'Unallocate its payments first.',
  void: 'A void document is final; create a new document instead.',
}

export function assertTransition(
  documentId: string,
  from: DocumentStatus,
  to: DocumentStatus,
  action: string,
): void {
  if (canTransition(from, to)) return
  throw new ErpError({
    code: knownErrorCodes.CONFLICT,
    message: `Document ${documentId} is ${from} and cannot be ${action}.`,
    fix: ACTION_FIX[from],
    details: { documentId, status: from, target: to },
  })
}

/** Status after allocations: posted with nothing paid, paid once the total is covered. */
export function paidStatus(paidMinor: bigint, totalMinor: bigint): DocumentStatus {
  if (paidMinor === 0n) return 'posted'
  return paidMinor < totalMinor ? 'partially_paid' : 'paid'
}

/** Amount of an exact decimal quantity at a unit price, rounded half-up to minor units. */
export function lineAmountMinor(quantity: string, unitPrice: Money): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(quantity)
  if (match === null) {
    throw invalidInput(
      `Quantity must be a positive exact decimal, received ${JSON.stringify(quantity)}.`,
      {
        quantity,
      },
    )
  }
  const fraction = match[2] ?? ''
  const numerator = BigInt(`${match[1] ?? '0'}${fraction}`)
  return divideRound(unitPrice.amount * numerator, 10n ** BigInt(fraction.length), 'half-up')
}

/** Tax on an amount at a rate in basis points, rounded half-up. */
export function taxMinor(amountMinor: bigint, rateBps: bigint): bigint {
  return divideRound(amountMinor * rateBps, 10000n, 'half-up')
}

/** The amount a posting rule role takes from the document totals. */
export function roleAmount(
  type: PostableDocumentType,
  role: string,
  totals: { subtotal: Money; tax: Money; total: Money },
): Money {
  switch (type) {
    case 'invoice':
    case 'credit_note':
      if (role === 'receivable') return totals.total
      if (role === 'revenue') return totals.subtotal
      if (role === 'tax') return totals.tax
      break
    case 'bill':
      if (role === 'expense') return totals.subtotal
      if (role === 'tax_input') return totals.tax
      if (role === 'payable') return totals.total
      break
    case 'receipt':
      if (role === 'cash' || role === 'receivable') return totals.total
      break
  }
  throw invalidInput(`Role ${role} does not belong on a ${type} posting rule.`, { role, type })
}

/** The rule role a payment allocation clears against. */
export function settlementRole(type: DocumentType): string {
  return type === 'bill' ? 'payable' : 'receivable'
}

export function formatDocumentNumber(value: bigint): string {
  return value.toString().padStart(6, '0')
}

/** JSON with object keys sorted, so equal values hash equally whatever their key order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
    return Object.fromEntries(
      Object.entries(entry as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    )
  })
}

export function requestHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex')
}
