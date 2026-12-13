import { isErpError, Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import {
  classic,
  compileTemplate,
  defineTheme,
  html,
  type InvoiceView,
  invoiceView,
  modern,
  type RenderableDocument,
  renderInvoice,
  themes,
} from '../src/index'

const usd = (minor: bigint) => Money.of(minor, 'USD')

const document = (overrides: Partial<RenderableDocument> = {}): RenderableDocument => ({
  type: 'invoice',
  series: 'INV',
  number: '000042',
  currency: 'USD',
  status: 'posted',
  occurredOn: '2026-06-15',
  dueOn: '2026-07-15',
  subtotal: usd(10_000n),
  tax: usd(1_800n),
  total: usd(11_800n),
  paid: usd(0n),
  outstanding: usd(11_800n),
  metadata: { notes: 'Thank you\nfor your business', reference: 'PO-9' },
  lines: [
    {
      description: 'Design <b>work</b> & "review"',
      quantity: '2.5',
      unitPrice: usd(4_000n),
      amount: usd(10_000n),
      tax: usd(1_800n),
      taxCode: 'VAT18',
    },
  ],
  ...overrides,
})

const view = (
  overrides: Partial<RenderableDocument> = {},
  logoUrl: string | null = null,
): InvoiceView =>
  invoiceView(document(overrides), {
    seller: { name: 'Pima Ltd', address: ['Plot 1', 'Kampala'], taxId: 'TIN-1' },
    buyer: { name: 'Acme <script>alert(1)</script>', email: 'ap@acme.test' },
    locale: 'en-US',
    taxCodes: [{ code: 'VAT18', name: 'VAT', rateBps: 1800 }],
    paymentInstructions: ['Bank: Stanbic 0123456789'],
    logoUrl,
  })

describe('invoiceView', () => {
  it('formats everything a template prints', () => {
    expect(view()).toMatchObject({
      title: 'Invoice',
      number: 'INV-000042',
      date: 'Jun 15, 2026',
      due: 'Jul 15, 2026',
      total: '$118.00',
      hasPayments: false,
      stamp: false,
      reference: 'PO-9',
      taxes: [{ label: 'VAT (18%)', base: '$100.00', tax: '$18.00' }],
      lines: [{ index: 1, quantity: '2.5', unitPrice: '$40.00', taxRate: '18%' }],
    })
    expect(view({ number: null, status: 'draft' })).toMatchObject({
      number: 'Draft',
      stamp: true,
      statusLabel: 'Draft',
    })
    expect(
      view({ paid: usd(5_000n), outstanding: usd(6_800n), status: 'partially_paid' }),
    ).toMatchObject({
      hasPayments: true,
      balanceDue: '$68.00',
    })
  })

  it('drops logo URLs that are not https or inline images', () => {
    expect(view({}, 'javascript:alert(1)').logoUrl).toBeNull()
    expect(view({}, 'http://example.com/logo.png').logoUrl).toBeNull()
    expect(view({}, 'https://cdn.example.com/logo.png').logoUrl).toBe(
      'https://cdn.example.com/logo.png',
    )
  })
})

describe('renderInvoice', () => {
  it('renders both built-in templates as complete, escaped pages', () => {
    for (const template of [classic, modern]) {
      const page = renderInvoice(view({}, 'https://cdn.example.com/logo.png'), {
        template,
        theme: themes.modern,
      })
      expect(page.startsWith('<!doctype html>')).toBe(true)
      expect(page).toContain('<html lang="en-US">')
      expect(page).toContain('<title>Invoice INV-000042</title>')
      expect(page).toContain(`data-template="${template.name}"`)
      expect(page).toContain('$118.00')
      expect(page).toContain('Design &lt;b&gt;work&lt;/b&gt; &amp; &quot;review&quot;')
      expect(page).toContain('Acme &lt;script&gt;')
      expect(page).not.toContain('<script>')
      expect(page).toContain('--pc-accent:#0f766e')
      expect(page).toContain('Bank: Stanbic 0123456789')
    }
  })

  it('renders a fragment scoped to .pc-invoice for embedding', () => {
    const fragment = renderInvoice(view(), { output: 'fragment' })
    expect(fragment.startsWith('<style>')).toBe(true)
    expect(fragment).toContain('<div class="pc-invoice" data-template="classic">')
    expect(fragment).not.toContain('<html')
  })

  it('stamps paid and void documents', () => {
    expect(
      renderInvoice(view({ status: 'paid', paid: usd(11_800n), outstanding: usd(0n) })),
    ).toContain('pc-stamp-paid')
    expect(renderInvoice(view({ status: 'void' }))).toContain('pc-stamp-void')
  })

  it('takes a template written with the html tag', () => {
    const page = renderInvoice(view(), {
      template: {
        name: 'tiny',
        css: '',
        body: (v) => html`<h1>${v.title} ${v.number}</h1><p>${v.buyer.name}</p>`,
      },
    })
    expect(page).toContain(
      '<h1>Invoice INV-000042</h1><p>Acme &lt;script&gt;alert(1)&lt;/script&gt;</p>',
    )
  })
})

describe('themes', () => {
  it('accepts brand overrides and refuses anything that is not a plain CSS value', () => {
    expect(
      defineTheme({ accent: 'rgb(200, 30, 60)', fontFamily: "'Roboto', sans-serif" }).accent,
    ).toBe('rgb(200, 30, 60)')
    for (const accent of [
      'red;}</style><script>',
      'url(https://x.test/a.png)',
      'red\\3b',
      '@import x',
    ]) {
      const error = (() => {
        try {
          defineTheme({ accent })
        } catch (caught) {
          return caught
        }
      })()
      expect(isErpError(error) && error.code === 'INVALID_INPUT').toBe(true)
    }
  })
})

describe('compileTemplate', () => {
  const source = `<h1>{{title}} {{number}}</h1>
{{#each lines}}<p>{{@number}}. {{description}} x{{quantity}} = {{amount}} ({{labels.tax}})</p>{{/each}}
{{#if hasPayments}}<b>{{balanceDue}}</b>{{else}}<b>{{total}}</b>{{/if}}
{{#unless notes}}no notes{{/unless}}{{#if notes}}<i>{{notes}}</i>{{/if}}
{{amounts.total}}|{{nothing.here}}|{{buyer}}`

  it('prints escaped values, loops and conditions from the view', () => {
    const template = compileTemplate(source, {
      name: 'tenant',
      css: '.pc-invoice h1{color:var(--pc-accent)}',
    })
    const page = renderInvoice(view(), { template })
    expect(page).toContain('<h1>Invoice INV-000042</h1>')
    expect(page).toContain(
      '<p>1. Design &lt;b&gt;work&lt;/b&gt; &amp; &quot;review&quot; x2.5 = $100.00 (Tax)</p>',
    )
    expect(page).toContain('<b>$118.00</b>')
    expect(page).toContain('<i>Thank you\nfor your business</i>')
    expect(page).not.toContain('no notes')
    expect(page).toContain('118.00||')
    expect(page).toContain('.pc-invoice h1{color:var(--pc-accent)}')
  })

  it('refuses broken templates and unsafe CSS with a pointer to the problem', () => {
    const refused = (text: string, css = '') => {
      try {
        compileTemplate(text, { css })
        return null
      } catch (caught) {
        return isErpError(caught) ? caught.message : String(caught)
      }
    }
    expect(refused('{{#each lines}}x')).toMatch(/never closed/)
    expect(refused('{{#if a}}x{{/each}}')).toMatch(/closes nothing open/)
    expect(refused('{{#with buyer}}{{/with}}')).toMatch(/Unknown block/)
    expect(refused('{{else}}')).toMatch(/not inside/)
    expect(refused('{{constructor.name}} {{a b}}')).toMatch(/Unexpected/)
    expect(refused('ok', '</style><script>')).toMatch(/may not contain/)
    expect(refused('ok', 'body{background:url(https://x.test)}')).toMatch(/may not contain/)
  })

  it('cannot reach the prototype chain', () => {
    const page = renderInvoice(view(), {
      template: compileTemplate('[{{constructor}}][{{title.length}}][{{__proto__}}]'),
    })
    expect(page).toContain('[][][]')
  })
})
