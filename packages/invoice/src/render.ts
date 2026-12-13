import { escapeHtml } from './html'
import { baseCss } from './templates/base'
import { classic } from './templates/classic'
import type { InvoiceTemplate } from './templates/types'
import { type InvoiceTheme, themeCss, themes } from './theme'
import type { InvoiceView } from './view'

export interface RenderOptions {
  /** Default `classic`. */
  readonly template?: InvoiceTemplate
  /** Default `themes.classic`. */
  readonly theme?: InvoiceTheme
  /**
   * `document` (default): a complete HTML page, ready to print, save as PDF
   * or attach to an email. `fragment`: a `<style>` and a `<div>` to place in
   * your own page; every rule is scoped to `.pc-invoice`.
   */
  readonly output?: 'document' | 'fragment'
}

/** Render a document view to HTML. */
export function renderInvoice(view: InvoiceView, options: RenderOptions = {}): string {
  const template = options.template ?? classic
  const theme = options.theme ?? themes.classic
  const style = `<style>${baseCss}${themeCss(theme)}${template.css}</style>`
  const body = `<div class="pc-invoice" data-template="${escapeHtml(template.name)}">${template.body(view).value}</div>`
  if (options.output === 'fragment') return `${style}\n${body}`
  const lang = view.locale === null ? '' : ` lang="${escapeHtml(view.locale)}"`
  return `<!doctype html>
<html${lang}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`${view.title} ${view.number}`)}</title>
${style}
</head>
<body style="margin:0">
${body}
</body>
</html>`
}
