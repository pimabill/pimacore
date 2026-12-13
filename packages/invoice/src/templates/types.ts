import type { SafeHtml } from '../html'
import type { InvoiceView } from '../view'

/**
 * A layout for documents. `body` returns the markup inside `.pc-invoice`;
 * `css` styles it, using the theme's custom properties (`var(--pc-accent)`).
 * Write your own with the `html` tag, or compile one from text with
 * `compileTemplate`.
 */
export interface InvoiceTemplate {
  readonly name: string
  readonly css: string
  readonly body: (view: InvoiceView) => SafeHtml
}
