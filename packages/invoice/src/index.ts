/**
 * Build invoices with live, exact totals, and render any PimaCore document
 * to themeable HTML from built-in templates or your own.
 *
 * @module @pimacore/invoice
 */
export {
  type ComputedLine,
  type ComputeOptions,
  type CreateDocumentRequest,
  type CreateDraftOptions,
  computeInvoice,
  createInvoiceDraft,
  type DocumentKind,
  type DocumentLike,
  type DraftIssue,
  type DraftLine,
  type DraftTaxTotal,
  type DraftTotals,
  draftDocument,
  draftFromDocument,
  draftToRequest,
  type InvoiceDraft,
  type InvoiceDraftAction,
  type ItemLike,
  invoiceDraftReducer,
  type TaxCodeLike,
  type ToRequestOptions,
} from './builder'
export { escapeHtml, html, isSafeHtml, raw, type SafeHtml } from './html'
export { type RenderOptions, renderInvoice } from './render'
export { classic } from './templates/classic'
export { compileTemplate } from './templates/compile'
export { modern } from './templates/modern'
export type { InvoiceTemplate } from './templates/types'
export { defineTheme, type InvoiceTheme, themeCss, themes } from './theme'
export {
  defaultInvoiceLabels,
  type InvoiceLabels,
  type InvoiceView,
  type InvoiceViewLine,
  type InvoiceViewOptions,
  invoiceView,
  type PartyBlock,
  partyBlock,
  type RenderableDocument,
} from './view'
