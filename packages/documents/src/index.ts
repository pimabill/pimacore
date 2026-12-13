/**
 * Quotes, orders, invoices, bills, credit notes and receipts.
 *
 * @module @pimacore/documents
 */
export {
  canTransition,
  DOCUMENT_STATUSES,
  DOCUMENT_TYPES,
  POSTABLE_TYPES,
  TRANSITIONS,
} from './domain'
export * from './operations'
export * from './schema'
export {
  createDocumentsService,
  type DocumentService,
  type DocumentsInternal,
  documents,
  documentsApi,
} from './service'
export type * from './types'
