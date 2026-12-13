import { html } from '../html'
import { footer, lines, meta, party, stamp, totals } from './base'
import type { InvoiceTemplate } from './types'

/** Logo and seller on the left, title and number on the right, a rule under the header. */
export const classic: InvoiceTemplate = {
  name: 'classic',
  css: `
.pc-classic .pc-header{display:flex;justify-content:space-between;gap:24px;padding-bottom:14px;border-bottom:2px solid var(--pc-accent)}
.pc-classic .pc-title{color:var(--pc-accent);font-size:2em;font-weight:700;text-align:right}
.pc-classic .pc-meta{margin-left:auto;margin-top:8px;width:auto}
.pc-classic .pc-meta td{padding:1px 0 1px 16px;text-align:right}
.pc-classic .pc-parties{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin:18px 0}
.pc-classic .pc-lines thead th{background:var(--pc-surface)}
`,
  body: (view) => html`<div class="pc-classic">
${stamp(view)}
<header class="pc-header">
  <div>${view.logoUrl ? html`<img class="pc-logo" src="${view.logoUrl}" alt="${view.seller.name}">` : html`<h2>${view.seller.name}</h2>`}</div>
  <div><h1 class="pc-title">${view.title}</h1>${meta(view)}</div>
</header>
<section class="pc-parties">
  <div><p class="pc-label">${view.labels.from}</p>${party(view.seller, view)}</div>
  <div><p class="pc-label">${view.labels.billTo}</p>${party(view.buyer, view)}</div>
</section>
${lines(view)}
${totals(view)}
${footer(view)}
</div>`,
}
