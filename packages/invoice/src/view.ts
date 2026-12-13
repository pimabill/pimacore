import { type CurrencyRegistry, Money } from '@pimacore/core'
import { formatDate, formatMoney } from '@pimacore/ui-core'
import type { DocumentKind, TaxCodeLike } from './builder'

/** A document as the client or the server returns it. */
export interface RenderableDocument {
  readonly type: DocumentKind
  readonly series: string
  readonly number: string | null
  readonly currency: string
  readonly status: string
  readonly occurredOn: string
  readonly dueOn: string | null
  readonly subtotal: Money
  readonly tax: Money
  readonly total: Money
  readonly paid: Money
  readonly outstanding: Money
  readonly voidReason?: string | null
  readonly metadata: Readonly<Record<string, unknown>>
  readonly lines: readonly {
    readonly description: string
    readonly quantity: string
    readonly unitPrice: Money
    readonly amount: Money
    readonly tax: Money
    readonly taxCode: string | null
  }[]
}

/** Who issues or receives the document, as it should print. */
export interface PartyBlock {
  readonly name: string
  readonly legalName?: string | null
  readonly taxId?: string | null
  /** Address lines, in print order. */
  readonly address?: readonly string[]
  readonly email?: string | null
  readonly phone?: string | null
  readonly website?: string | null
}

export interface InvoiceLabels {
  readonly titles: Readonly<Record<DocumentKind, string>>
  readonly statuses: Readonly<Record<string, string>>
  readonly number: string
  readonly date: string
  readonly due: string
  readonly dueOnReceipt: string
  readonly reference: string
  readonly from: string
  readonly billTo: string
  readonly taxId: string
  readonly description: string
  readonly quantity: string
  readonly unitPrice: string
  readonly tax: string
  readonly amount: string
  readonly subtotal: string
  readonly total: string
  readonly paid: string
  readonly balanceDue: string
  readonly notes: string
  readonly terms: string
  readonly payment: string
  readonly draft: string
}

export const defaultInvoiceLabels: InvoiceLabels = {
  titles: {
    invoice: 'Invoice',
    bill: 'Bill',
    credit_note: 'Credit note',
    receipt: 'Receipt',
    quote: 'Quote',
    order: 'Order',
  },
  statuses: {
    draft: 'Draft',
    pending_approval: 'Awaiting approval',
    approved: 'Approved',
    posted: 'Issued',
    partially_paid: 'Partly paid',
    paid: 'Paid',
    void: 'Void',
  },
  number: 'Number',
  date: 'Date',
  due: 'Due',
  dueOnReceipt: 'On receipt',
  reference: 'Reference',
  from: 'From',
  billTo: 'Bill to',
  taxId: 'Tax ID',
  description: 'Description',
  quantity: 'Qty',
  unitPrice: 'Unit price',
  tax: 'Tax',
  amount: 'Amount',
  subtotal: 'Subtotal',
  total: 'Total',
  paid: 'Paid',
  balanceDue: 'Balance due',
  notes: 'Notes',
  terms: 'Terms',
  payment: 'How to pay',
  draft: 'Draft',
}

export interface InvoiceViewOptions {
  readonly seller: PartyBlock
  readonly buyer: PartyBlock
  /** Shown in the header. An https or data URL. */
  readonly logoUrl?: string | null
  readonly locale?: string
  /** Translate or rename any label; `titles` and `statuses` merge per key. */
  readonly labels?: Partial<Omit<InvoiceLabels, 'titles' | 'statuses'>> & {
    readonly titles?: Partial<InvoiceLabels['titles']>
    readonly statuses?: Readonly<Record<string, string>>
  }
  /** For tax names and rates in the breakdown. */
  readonly taxCodes?: readonly TaxCodeLike[]
  /** Bank details, mobile money numbers, a payment link: one line each. */
  readonly paymentInstructions?: readonly string[]
  /** How the number prints. Default `INV-000042`. */
  readonly formatNumber?: (series: string, number: string) => string
  readonly registry?: CurrencyRegistry
}

export interface InvoiceViewLine {
  readonly index: number
  readonly description: string
  readonly quantity: string
  readonly unitPrice: string
  readonly amount: string
  readonly tax: string
  readonly taxCode: string | null
  /** `18%`, when the code is known. */
  readonly taxRate: string | null
}

/**
 * Everything a template prints, already formatted. Templates (built-in or
 * your own) read only this, so they need no formatting logic of their own.
 */
export interface InvoiceView {
  readonly type: DocumentKind
  readonly title: string
  /** `INV-000042`, or the draft label before a gapless number is assigned. */
  readonly number: string
  readonly status: string
  readonly statusLabel: string
  /** True for drafts, void and paid documents: templates show a stamp. */
  readonly stamp: boolean
  readonly voidReason: string | null
  readonly date: string
  readonly due: string
  readonly reference: string | null
  readonly currency: string
  readonly seller: PartyBlock
  readonly buyer: PartyBlock
  readonly logoUrl: string | null
  readonly lines: readonly InvoiceViewLine[]
  readonly hasTax: boolean
  readonly taxes: readonly { readonly label: string; readonly base: string; readonly tax: string }[]
  readonly subtotal: string
  readonly tax: string
  readonly total: string
  readonly paid: string
  readonly balanceDue: string
  /** True once anything is paid: templates then show paid and balance due. */
  readonly hasPayments: boolean
  readonly notes: string | null
  readonly terms: string | null
  readonly paymentInstructions: readonly string[]
  readonly labels: InvoiceLabels
  readonly locale: string | null
  /** The unformatted amounts, for templates that compute or compare. */
  readonly amounts: {
    readonly subtotal: Money
    readonly tax: Money
    readonly total: Money
    readonly paid: Money
    readonly outstanding: Money
  }
  /** The document's metadata, for custom templates. */
  readonly metadata: Readonly<Record<string, unknown>>
}

/** Format a document for printing. */
export function invoiceView(
  document: RenderableDocument,
  options: InvoiceViewOptions,
): InvoiceView {
  const labels: InvoiceLabels = {
    ...defaultInvoiceLabels,
    ...options.labels,
    titles: { ...defaultInvoiceLabels.titles, ...options.labels?.titles },
    statuses: { ...defaultInvoiceLabels.statuses, ...options.labels?.statuses },
  }
  const locale = options.locale
  const money = (value: Money) => formatMoney(value, { locale, registry: options.registry })
  const codes = new Map((options.taxCodes ?? []).map((code) => [code.code, code]))
  const rate = (bps: number) =>
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }).format(
      bps / 10_000,
    )
  const quantity = (value: string) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: 20 }).format(value as `${number}`)
  const text = (key: string) => {
    const value = document.metadata[key]
    return typeof value === 'string' && value.trim() !== '' ? value : null
  }

  const zero = Money.zero(document.currency, options.registry)
  const byCode = new Map<string, { base: Money; tax: Money }>()
  for (const line of document.lines) {
    if (line.taxCode === null) continue
    const entry = byCode.get(line.taxCode) ?? { base: zero, tax: zero }
    byCode.set(line.taxCode, { base: entry.base.plus(line.amount), tax: entry.tax.plus(line.tax) })
  }

  const formatNumber = options.formatNumber ?? ((series, number) => `${series}-${number}`)
  return {
    type: document.type,
    title: labels.titles[document.type],
    number:
      document.number === null ? labels.draft : formatNumber(document.series, document.number),
    status: document.status,
    statusLabel: labels.statuses[document.status] ?? document.status,
    stamp: ['draft', 'pending_approval', 'approved', 'void', 'paid'].includes(document.status),
    voidReason: document.voidReason ?? null,
    date: formatDate(document.occurredOn, { locale }),
    due: document.dueOn === null ? labels.dueOnReceipt : formatDate(document.dueOn, { locale }),
    reference: text('reference'),
    currency: document.currency,
    seller: options.seller,
    buyer: options.buyer,
    logoUrl: safeImageUrl(options.logoUrl ?? null),
    lines: document.lines.map((line, index) => {
      const code = line.taxCode === null ? undefined : codes.get(line.taxCode)
      return {
        index: index + 1,
        description: line.description,
        quantity: quantity(line.quantity),
        unitPrice: money(line.unitPrice),
        amount: money(line.amount),
        tax: money(line.tax),
        taxCode: line.taxCode,
        taxRate: code === undefined ? null : rate(code.rateBps),
      }
    }),
    hasTax: !document.tax.isZero(),
    taxes: [...byCode].map(([code, entry]) => {
      const known = codes.get(code)
      return {
        label: known === undefined ? code : `${known.name} (${rate(known.rateBps)})`,
        base: money(entry.base),
        tax: money(entry.tax),
      }
    }),
    subtotal: money(document.subtotal),
    tax: money(document.tax),
    total: money(document.total),
    paid: money(document.paid),
    balanceDue: money(document.outstanding),
    hasPayments: !document.paid.isZero(),
    notes: text('notes'),
    terms: text('terms'),
    paymentInstructions: options.paymentInstructions ?? [],
    labels,
    locale: locale ?? null,
    amounts: {
      subtotal: document.subtotal,
      tax: document.tax,
      total: document.total,
      paid: document.paid,
      outstanding: document.outstanding,
    },
    metadata: document.metadata,
  }
}

/** A party from `@pimacore/parties`, with its addresses and contacts, as a print block. */
export function partyBlock(
  party: {
    readonly displayName: string
    readonly legalName: string | null
    readonly taxId: string | null
  },
  addresses: readonly {
    readonly kind: string
    readonly line1: string
    readonly line2: string | null
    readonly city: string
    readonly region: string | null
    readonly postalCode: string | null
    readonly country: string
  }[] = [],
  contacts: readonly { readonly kind: string; readonly value: string }[] = [],
): PartyBlock {
  const address = addresses.find((entry) => entry.kind === 'billing') ?? addresses[0]
  return {
    name: party.displayName,
    legalName: party.legalName,
    taxId: party.taxId,
    address:
      address === undefined
        ? []
        : [
            address.line1,
            address.line2,
            [address.city, address.region, address.postalCode].filter(Boolean).join(', '),
            address.country,
          ].filter((line): line is string => typeof line === 'string' && line !== ''),
    email: contacts.find((entry) => entry.kind === 'email')?.value ?? null,
    phone: contacts.find((entry) => entry.kind === 'phone')?.value ?? null,
  }
}

/** Only https and inline image URLs reach a template: no javascript:, no plain http. */
function safeImageUrl(url: string | null): string | null {
  if (url === null) return null
  if (/^https:\/\/[^\s"'<>]+$/i.test(url)) return url
  if (/^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[a-z0-9+/=]+$/i.test(url)) return url
  return null
}
