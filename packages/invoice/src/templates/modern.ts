import { html } from '../html'
import { footer, lines, meta, party, stamp, totals } from './base'
import type { InvoiceTemplate } from './types'

/** A colour band with the title and amount due, then soft cards for the parties. */
export const modern: InvoiceTemplate = {
  name: 'modern',
  css: `
.pc-modern .pc-band{background:var(--pc-accent);color:var(--pc-accent-text);border-radius:var(--pc-radius);padding:18px 22px;display:flex;justify-content:space-between;align-items:flex-end;gap:24px}
.pc-modern .pc-band h1{font-size:1.9em;font-weight:700}
.pc-modern .pc-band .pc-due-amount{font-size:1.6em;font-weight:700;text-align:right}
.pc-modern .pc-band .pc-label{color:inherit;opacity:.8}
.pc-modern .pc-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;gap:24px}
.pc-modern .pc-meta{width:auto}
.pc-modern .pc-meta td{padding:1px 0 1px 16px;text-align:right}
.pc-modern .pc-parties{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:16px 0}
.pc-modern .pc-card{background:var(--pc-surface);border-radius:var(--pc-radius);padding:12px 14px}
.pc-modern .pc-lines th{border-bottom:2px solid var(--pc-accent)}
.pc-modern .pc-band .pc-stamp{position:static;transform:none;display:inline-block;margin-left:10px;vertical-align:middle;font-size:.45em;letter-spacing:.12em;border-width:1.5px;padding:2px 8px;opacity:.9;color:inherit}
`,
  body: (view) => html`<div class="pc-modern">
<div class="pc-top">
  <div>${view.logoUrl ? html`<img class="pc-logo" src="${view.logoUrl}" alt="${view.seller.name}">` : html`<h2>${view.seller.name}</h2>`}</div>
  ${meta(view)}
</div>
<div class="pc-band">
  <div><p class="pc-label">${view.number}</p><h1>${view.title}${stamp(view)}</h1></div>
  <div><p class="pc-label">${view.hasPayments ? view.labels.balanceDue : view.labels.total}</p><p class="pc-due-amount">${view.hasPayments ? view.balanceDue : view.total}</p></div>
</div>
<section class="pc-parties">
  <div class="pc-card"><p class="pc-label">${view.labels.from}</p>${party(view.seller, view)}</div>
  <div class="pc-card"><p class="pc-label">${view.labels.billTo}</p>${party(view.buyer, view)}</div>
</section>
${lines(view)}
${totals(view)}
${footer(view)}
</div>`,
}
