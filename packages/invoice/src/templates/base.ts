import { html, type SafeHtml } from '../html'
import type { InvoiceView, PartyBlock } from '../view'

/** Styles every built-in template shares: type, tables, print behaviour. */
export const baseCss = `
.pc-invoice{box-sizing:border-box;color:var(--pc-text);background:var(--pc-background);font-family:var(--pc-font);font-size:var(--pc-font-size);line-height:1.45;max-width:210mm;margin:0 auto;padding:12mm;position:relative;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.pc-invoice *,.pc-invoice *::before,.pc-invoice *::after{box-sizing:inherit}
.pc-invoice h1,.pc-invoice h2,.pc-invoice h3{font-family:var(--pc-heading-font);margin:0;line-height:1.2}
.pc-invoice p{margin:0}
.pc-invoice .pc-muted{color:var(--pc-muted)}
.pc-invoice .pc-logo{max-height:var(--pc-logo-height);max-width:60mm;display:block}
.pc-invoice .pc-party-name{font-weight:600}
.pc-invoice .pc-label{color:var(--pc-muted);font-size:.8em;text-transform:uppercase;letter-spacing:.06em;margin-bottom:2px}
.pc-invoice table{width:100%;border-collapse:collapse}
.pc-invoice .pc-lines th{text-align:left;font-weight:600;font-size:.85em;color:var(--pc-muted);padding:8px;border-bottom:1px solid var(--pc-border)}
.pc-invoice .pc-lines td{padding:8px;border-bottom:1px solid var(--pc-border);vertical-align:top}
.pc-invoice .pc-lines tr{break-inside:avoid}
.pc-invoice .pc-num,.pc-invoice .pc-lines th.pc-num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.pc-invoice .pc-totals{margin-left:auto;width:min(100%,80mm);margin-top:12px}
.pc-invoice .pc-totals td{padding:5px 8px}
.pc-invoice .pc-totals .pc-grand td{font-weight:700;font-size:1.15em;border-top:2px solid var(--pc-accent)}
.pc-invoice .pc-totals .pc-due td{font-weight:700;color:var(--pc-accent)}
.pc-invoice .pc-section{margin-top:18px;break-inside:avoid}
.pc-invoice .pc-pre{white-space:pre-line}
.pc-invoice .pc-stamp{position:absolute;top:30mm;right:14mm;transform:rotate(-14deg);border:3px solid currentColor;border-radius:6px;padding:4px 14px;font-weight:800;font-size:1.6em;text-transform:uppercase;letter-spacing:.1em;opacity:.35;color:var(--pc-muted)}
.pc-invoice .pc-stamp-paid{color:#15803d}
.pc-invoice .pc-stamp-void{color:#b91c1c}
@media print{.pc-invoice{padding:0;max-width:none}}
`

export function party(block: PartyBlock, view: InvoiceView): SafeHtml {
  return html`<p class="pc-party-name">${block.name}</p>
${block.legalName !== null && block.legalName !== undefined && block.legalName !== block.name ? html`<p>${block.legalName}</p>` : ''}
${(block.address ?? []).map((line) => html`<p>${line}</p>`)}
${block.email ? html`<p>${block.email}</p>` : ''}
${block.phone ? html`<p>${block.phone}</p>` : ''}
${block.website ? html`<p>${block.website}</p>` : ''}
${block.taxId ? html`<p class="pc-muted">${view.labels.taxId}: ${block.taxId}</p>` : ''}`
}

export function stamp(view: InvoiceView): SafeHtml {
  if (!view.stamp) return html``
  return html`<div class="pc-stamp pc-stamp-${view.status}" aria-hidden="true">${view.statusLabel}</div>`
}

export function lines(view: InvoiceView): SafeHtml {
  const l = view.labels
  return html`<table class="pc-lines">
<thead><tr><th>${l.description}</th><th class="pc-num">${l.quantity}</th><th class="pc-num">${l.unitPrice}</th>${view.hasTax ? html`<th class="pc-num">${l.tax}</th>` : ''}<th class="pc-num">${l.amount}</th></tr></thead>
<tbody>${view.lines.map(
    (line) =>
      html`<tr><td>${line.description}</td><td class="pc-num">${line.quantity}</td><td class="pc-num">${line.unitPrice}</td>${view.hasTax ? html`<td class="pc-num">${line.taxRate ?? line.taxCode ?? ''}</td>` : ''}<td class="pc-num">${line.amount}</td></tr>`,
  )}</tbody>
</table>`
}

export function totals(view: InvoiceView): SafeHtml {
  const l = view.labels
  return html`<table class="pc-totals">
<tr><td>${l.subtotal}</td><td class="pc-num">${view.subtotal}</td></tr>
${view.taxes.map((tax) => html`<tr><td>${tax.label}</td><td class="pc-num">${tax.tax}</td></tr>`)}
${view.hasTax && view.taxes.length === 0 ? html`<tr><td>${l.tax}</td><td class="pc-num">${view.tax}</td></tr>` : ''}
<tr class="pc-grand"><td>${l.total}</td><td class="pc-num">${view.total}</td></tr>
${view.hasPayments ? html`<tr><td>${l.paid}</td><td class="pc-num">${view.paid}</td></tr><tr class="pc-due"><td>${l.balanceDue}</td><td class="pc-num">${view.balanceDue}</td></tr>` : ''}
</table>`
}

export function footer(view: InvoiceView): SafeHtml {
  const l = view.labels
  return html`${view.notes ? html`<div class="pc-section"><p class="pc-label">${l.notes}</p><p class="pc-pre">${view.notes}</p></div>` : ''}
${view.terms ? html`<div class="pc-section"><p class="pc-label">${l.terms}</p><p class="pc-pre">${view.terms}</p></div>` : ''}
${view.paymentInstructions.length > 0 ? html`<div class="pc-section"><p class="pc-label">${l.payment}</p>${view.paymentInstructions.map((line) => html`<p>${line}</p>`)}</div>` : ''}`
}

export function meta(view: InvoiceView): SafeHtml {
  const l = view.labels
  return html`<table class="pc-meta">
<tr><td class="pc-muted">${l.number}</td><td>${view.number}</td></tr>
<tr><td class="pc-muted">${l.date}</td><td>${view.date}</td></tr>
${view.type === 'invoice' || view.type === 'bill' ? html`<tr><td class="pc-muted">${l.due}</td><td>${view.due}</td></tr>` : ''}
${view.reference ? html`<tr><td class="pc-muted">${l.reference}</td><td>${view.reference}</td></tr>` : ''}
</table>`
}
