import {
  type CurrencyRegistry,
  defaultCurrencies,
  ErpError,
  knownErrorCodes,
  Money,
} from '@pimacore/core'
import { formatMoney, parseMoney, today } from '@pimacore/ui-core'
import type { RenderableDocument } from './view'

export type DocumentKind = 'invoice' | 'bill' | 'credit_note' | 'receipt' | 'quote' | 'order'

/** One line as it is being edited: amounts are the text the person typed. */
export interface DraftLine {
  readonly key: string
  readonly description: string
  readonly itemId: string | null
  /** As typed, e.g. `2` or `1.5`, in the builder's locale. */
  readonly quantity: string
  /** As typed, e.g. `1,250.00`, in the builder's locale. */
  readonly unitPrice: string
  readonly taxCode: string | null
  /** Post this line to its own revenue or expense account instead of the posting rule's. */
  readonly accountId?: string | null
  /** Bills only: the lot the received stock goes into, for an item tracked by lot. */
  readonly lot?: string | null
  /** Bills only: the lot's last day of use, for an item tracked with expiry. */
  readonly expiresOn?: string | null
}

/**
 * A document being built. Plain data: keep it in React state, a store, a URL
 * or local storage, and change it with `invoiceDraftReducer`.
 */
export interface InvoiceDraft {
  readonly type: DocumentKind
  readonly partyId: string | null
  readonly currency: string
  /** How quantities and prices are typed, e.g. `de-DE` for `1.234,50`. Null for the runtime's locale. */
  readonly locale: string | null
  readonly occurredOn: string
  /** Null for due on the document date. */
  readonly dueOn: string | null
  readonly series: string | null
  /** Your own reference, such as a purchase order number. Stored as `metadata.reference`. */
  readonly reference: string
  /** Shown on the document. Stored as `metadata.notes`. */
  readonly notes: string
  /** Payment terms shown on the document. Stored as `metadata.terms`. */
  readonly terms: string
  readonly lines: readonly DraftLine[]
  /** Any other metadata to store with the document. */
  readonly metadata: Readonly<Record<string, unknown>>
  /** Counter for line keys. */
  readonly nextLine: number
}

export interface CreateDraftOptions {
  readonly type?: DocumentKind
  readonly currency: string
  readonly partyId?: string | null
  /** How quantities and prices are typed. Defaults to the runtime's locale. */
  readonly locale?: string | null
  /** Defaults to today. */
  readonly occurredOn?: string
  readonly dueOn?: string | null
  readonly terms?: string
  /** Start with this many empty lines. Default 1. */
  readonly lines?: number
}

export function createInvoiceDraft(options: CreateDraftOptions): InvoiceDraft {
  const base: InvoiceDraft = {
    type: options.type ?? 'invoice',
    partyId: options.partyId ?? null,
    currency: options.currency.toUpperCase(),
    locale: options.locale ?? null,
    occurredOn: options.occurredOn ?? today(),
    dueOn: options.dueOn ?? null,
    series: null,
    reference: '',
    notes: '',
    terms: options.terms ?? '',
    lines: [],
    metadata: {},
    nextLine: 1,
  }
  let draft = base
  for (let i = 0; i < (options.lines ?? 1); i += 1) {
    draft = invoiceDraftReducer(draft, { type: 'addLine' })
  }
  return draft
}

/** A catalog item, or anything shaped like one. */
export interface ItemLike {
  readonly id: string
  readonly name: string
  readonly unitPrice: Money
  readonly taxCode: string | null
}

export type InvoiceDraftAction =
  | {
      readonly type: 'set'
      readonly patch: Partial<Omit<InvoiceDraft, 'lines' | 'nextLine'>>
    }
  | { readonly type: 'addLine'; readonly line?: Partial<Omit<DraftLine, 'key'>> }
  | {
      readonly type: 'addItem'
      readonly item: ItemLike
      readonly quantity?: string
    }
  | {
      readonly type: 'updateLine'
      readonly key: string
      readonly patch: Partial<Omit<DraftLine, 'key'>>
    }
  | { readonly type: 'removeLine'; readonly key: string }
  | { readonly type: 'moveLine'; readonly key: string; readonly to: number }
  | { readonly type: 'reset'; readonly draft: InvoiceDraft }

/** Every change to a draft, as a pure reducer: `useReducer(invoiceDraftReducer, draft)`. */
export function invoiceDraftReducer(draft: InvoiceDraft, action: InvoiceDraftAction): InvoiceDraft {
  switch (action.type) {
    case 'set':
      return { ...draft, ...action.patch }
    case 'addLine':
      return {
        ...draft,
        lines: [
          ...draft.lines,
          {
            description: '',
            itemId: null,
            quantity: '1',
            unitPrice: '',
            taxCode: null,
            ...action.line,
            key: `line-${draft.nextLine}`,
          },
        ],
        nextLine: draft.nextLine + 1,
      }
    case 'addItem': {
      const price = action.item.unitPrice
      // A price in another currency is not carried over: the person enters one.
      const formatted = price.currency === draft.currency ? priceText(price, draft.locale) : ''
      return invoiceDraftReducer(draft, {
        type: 'addLine',
        line: {
          description: action.item.name,
          itemId: action.item.id,
          quantity: action.quantity ?? '1',
          unitPrice: formatted,
          taxCode: action.item.taxCode,
        },
      })
    }
    case 'updateLine':
      return {
        ...draft,
        lines: draft.lines.map((line) =>
          line.key === action.key ? { ...line, ...action.patch, key: line.key } : line,
        ),
      }
    case 'removeLine':
      return { ...draft, lines: draft.lines.filter((line) => line.key !== action.key) }
    case 'moveLine': {
      const from = draft.lines.findIndex((line) => line.key === action.key)
      if (from === -1) return draft
      const lines = [...draft.lines]
      const [moved] = lines.splice(from, 1)
      if (moved === undefined) return draft
      lines.splice(Math.max(0, Math.min(action.to, lines.length)), 0, moved)
      return { ...draft, lines }
    }
    case 'reset':
      return action.draft
  }
}

export interface TaxCodeLike {
  readonly code: string
  readonly name: string
  readonly rateBps: number
}

/** Why a draft cannot be sent yet, pointing at the field to fix. */
export interface DraftIssue {
  /** `partyId`, `dueOn`, `lines`, or `lines.<key>.<field>`. */
  readonly path: string
  readonly code: 'required' | 'invalid' | 'precision' | 'unknown_tax_code' | 'due_before_date'
  readonly message: string
}

export interface ComputedLine {
  readonly key: string
  /** Null while the quantity or price cannot be read. */
  readonly amount: Money | null
  readonly tax: Money | null
  readonly total: Money | null
  readonly rateBps: number | null
  readonly issues: readonly DraftIssue[]
}

export interface DraftTaxTotal {
  readonly code: string
  readonly name: string
  readonly rateBps: number
  /** Sum of the line amounts taxed at this code. */
  readonly base: Money
  readonly tax: Money
}

export interface DraftTotals {
  readonly lines: readonly ComputedLine[]
  readonly subtotal: Money
  readonly tax: Money
  readonly total: Money
  /** One entry per tax code used, in the order first used. */
  readonly taxes: readonly DraftTaxTotal[]
  /** Every issue in the draft, lines included. */
  readonly issues: readonly DraftIssue[]
  readonly valid: boolean
}

export interface ComputeOptions {
  /** The tenant's tax codes, from `documents.tax_code.list`. */
  readonly taxCodes?: readonly TaxCodeLike[]
  readonly registry?: CurrencyRegistry
}

/**
 * Totals of a draft, computed with the server's own arithmetic: each line's
 * quantity times price rounded half-up to minor units, then its tax at the
 * code's rate rounded half-up. The totals here are the totals it posts with.
 */
export function computeInvoice(draft: InvoiceDraft, options: ComputeOptions = {}): DraftTotals {
  const registry = options.registry ?? defaultCurrencies
  const zero = Money.zero(draft.currency, registry)
  const locale = draft.locale ?? undefined
  const codes = new Map((options.taxCodes ?? []).map((code) => [code.code, code]))
  const issues: DraftIssue[] = []
  if (draft.partyId === null || draft.partyId === '') {
    issues.push({ path: 'partyId', code: 'required', message: 'Choose who the document is for.' })
  }
  if (draft.dueOn !== null && draft.dueOn < draft.occurredOn) {
    issues.push({
      path: 'dueOn',
      code: 'due_before_date',
      message: 'The due date cannot be before the document date.',
    })
  }
  if (draft.lines.length === 0) {
    issues.push({ path: 'lines', code: 'required', message: 'Add at least one line.' })
  }

  const taxes = new Map<string, { code: TaxCodeLike; base: Money; tax: Money }>()
  const lines = draft.lines.map((line): ComputedLine => {
    const lineIssues: DraftIssue[] = []
    const at = (field: string) => `lines.${line.key}.${field}`
    if (line.description.trim() === '') {
      lineIssues.push({ path: at('description'), code: 'required', message: 'Describe the line.' })
    }
    const quantity = normaliseQuantity(line.quantity, locale)
    if (quantity === null) {
      lineIssues.push({
        path: at('quantity'),
        code: line.quantity.trim() === '' ? 'required' : 'invalid',
        message: 'Enter a quantity greater than zero, such as 2 or 1.5.',
      })
    }
    const price = parseMoney(line.unitPrice, draft.currency, { locale, registry })
    if (!price.ok) {
      lineIssues.push({
        path: at('unitPrice'),
        code: price.reason === 'empty' ? 'required' : price.reason,
        message: price.message,
      })
    }
    let rate: TaxCodeLike | null = null
    if (line.taxCode !== null && line.taxCode !== '') {
      rate = codes.get(line.taxCode) ?? null
      if (rate === null && options.taxCodes !== undefined) {
        lineIssues.push({
          path: at('taxCode'),
          code: 'unknown_tax_code',
          message: `There is no tax code ${line.taxCode}.`,
        })
      }
    }
    issues.push(...lineIssues)
    if (quantity === null || !price.ok) {
      return {
        key: line.key,
        amount: null,
        tax: null,
        total: null,
        rateBps: rate?.rateBps ?? null,
        issues: lineIssues,
      }
    }
    const amount = price.value.timesDecimal(quantity, 'half-up')
    const tax = rate === null ? zero : amount.mulDiv(BigInt(rate.rateBps), 10_000n, 'half-up')
    if (rate !== null) {
      const entry = taxes.get(rate.code) ?? { code: rate, base: zero, tax: zero }
      taxes.set(rate.code, { code: rate, base: entry.base.plus(amount), tax: entry.tax.plus(tax) })
    }
    return {
      key: line.key,
      amount,
      tax,
      total: amount.plus(tax),
      rateBps: rate?.rateBps ?? null,
      issues: lineIssues,
    }
  })

  const subtotal = lines.reduce(
    (sum, line) => (line.amount === null ? sum : sum.plus(line.amount)),
    zero,
  )
  const tax = lines.reduce((sum, line) => (line.tax === null ? sum : sum.plus(line.tax)), zero)
  return {
    lines,
    subtotal,
    tax,
    total: subtotal.plus(tax),
    taxes: [...taxes.values()].map((entry) => ({
      code: entry.code.code,
      name: entry.code.name,
      rateBps: entry.code.rateBps,
      base: entry.base,
      tax: entry.tax,
    })),
    issues,
    valid: issues.length === 0,
  }
}

/** The input of `documents.document.create` (and `documents.document.issue`). */
export interface CreateDocumentRequest {
  readonly type: DocumentKind
  readonly partyId: string
  readonly currency: string
  readonly occurredOn: string
  readonly dueOn?: string
  readonly series?: string
  readonly idempotencyKey: string
  readonly lines: readonly {
    readonly description: string
    readonly itemId: string | null
    readonly quantity: string
    readonly unitPrice: Money
    readonly taxCode: string | null
    readonly accountId?: string
    readonly lot?: string
    readonly expiresOn?: string
  }[]
  readonly metadata: Readonly<Record<string, unknown>>
}

export interface ToRequestOptions extends ComputeOptions {
  /** One per document the person means to create: generate it when the form opens, so a double submit cannot create two. */
  readonly idempotencyKey: string
}

/**
 * The request that creates the draft on the server. Throws `INVALID_INPUT`,
 * with every issue in `details.issues`, when the draft is not ready.
 */
export function draftToRequest(
  draft: InvoiceDraft,
  options: ToRequestOptions,
): CreateDocumentRequest {
  const totals = computeInvoice(draft, options)
  if (!totals.valid || draft.partyId === null) {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: `The ${draft.type.replace('_', ' ')} is not ready: ${totals.issues.map((issue) => issue.message).join(' ')}`,
      fix: 'Check computeInvoice(draft).issues and correct each field it names.',
      details: { issues: totals.issues },
    })
  }
  const registry = options.registry ?? defaultCurrencies
  const locale = draft.locale ?? undefined
  const metadata: Record<string, unknown> = { ...draft.metadata }
  if (draft.reference.trim() !== '') metadata.reference = draft.reference.trim()
  if (draft.notes.trim() !== '') metadata.notes = draft.notes.trim()
  if (draft.terms.trim() !== '') metadata.terms = draft.terms.trim()
  return {
    type: draft.type,
    partyId: draft.partyId,
    currency: draft.currency,
    occurredOn: draft.occurredOn,
    ...(draft.dueOn === null ? {} : { dueOn: draft.dueOn }),
    ...(draft.series === null ? {} : { series: draft.series }),
    idempotencyKey: options.idempotencyKey,
    lines: draft.lines.map((line) => {
      const price = parseMoney(line.unitPrice, draft.currency, { locale, registry })
      if (!price.ok) throw new Error('unreachable: checked by computeInvoice')
      return {
        description: line.description.trim(),
        itemId: line.itemId,
        quantity: normaliseQuantity(line.quantity, locale) ?? '0',
        unitPrice: price.value,
        taxCode: line.taxCode === '' ? null : line.taxCode,
        ...(line.accountId === undefined || line.accountId === null || line.accountId === ''
          ? {}
          : { accountId: line.accountId }),
        ...(line.lot === undefined || line.lot === null || line.lot.trim() === ''
          ? {}
          : {
              lot: line.lot.trim(),
              ...(line.expiresOn === undefined || line.expiresOn === null || line.expiresOn === ''
                ? {}
                : { expiresOn: line.expiresOn }),
            }),
      }
    }),
    metadata,
  }
}

/** A document, or anything shaped like one, to start a new draft from. */
export interface DocumentLike {
  readonly type: DocumentKind
  readonly partyId: string
  readonly currency: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly lines: readonly {
    readonly description: string
    readonly itemId: string | null
    readonly quantity: string
    readonly unitPrice: Money
    readonly taxCode: string | null
    readonly accountId?: string | null
  }[]
}

/**
 * A new draft with the lines, party and notes of an existing document:
 * "duplicate", "invoice again", or a credit note from an invoice (pass `type`).
 * Dates start from today.
 */
export function draftFromDocument(
  document: DocumentLike,
  options: {
    readonly type?: DocumentKind
    readonly occurredOn?: string
    readonly locale?: string | null
  } = {},
): InvoiceDraft {
  const text = (key: string) => {
    const value = document.metadata[key]
    return typeof value === 'string' ? value : ''
  }
  const { reference: _reference, notes: _notes, terms: _terms, ...metadata } = document.metadata
  let draft: InvoiceDraft = {
    ...createInvoiceDraft({
      type: options.type ?? document.type,
      currency: document.currency,
      partyId: document.partyId,
      locale: options.locale ?? null,
      ...(options.occurredOn === undefined ? {} : { occurredOn: options.occurredOn }),
      lines: 0,
    }),
    notes: text('notes'),
    terms: text('terms'),
    metadata,
  }
  for (const line of document.lines) {
    draft = invoiceDraftReducer(draft, {
      type: 'addLine',
      line: {
        description: line.description,
        itemId: line.itemId,
        quantity: quantityText(line.quantity, draft.locale),
        unitPrice: priceText(line.unitPrice, draft.locale),
        taxCode: line.taxCode,
        accountId: line.accountId ?? null,
      },
    })
  }
  return draft
}

/** A price as a person would type it in the locale, e.g. `1.234,50`. */
function priceText(price: Money, locale: string | null): string {
  return formatMoney(price, { locale: locale ?? undefined, display: 'none' })
}

/** An exact quantity such as `1.5` as typed in the locale, e.g. `1,5`. */
function quantityText(quantity: string, locale: string | null): string {
  return new Intl.NumberFormat(locale ?? undefined, {
    maximumFractionDigits: 20,
    useGrouping: false,
  }).format(quantity as `${number}`)
}

/** A typed quantity as the exact decimal the server takes, or null. */
function normaliseQuantity(text: string, locale: string | undefined): string | null {
  const decimal =
    new Intl.NumberFormat(locale).formatToParts(1.5).find((part) => part.type === 'decimal')
      ?.value ?? '.'
  const value = text.trim().split(decimal).join('.')
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value)
  if (match === null) return null
  const fraction = (match[2] ?? '').replace(/0+$/, '')
  const whole = (match[1] ?? '0').replace(/^0+(?=\d)/, '')
  if (/^0*$/.test(whole + fraction)) return null
  return fraction === '' ? whole : `${whole}.${fraction}`
}

/**
 * A draft as a document, for previewing it with `invoiceView` and
 * `renderInvoice` before it is saved. Lines that cannot be read yet are left
 * out; the number shows as a draft.
 */
export function draftDocument(
  draft: InvoiceDraft,
  totals: DraftTotals,
  options: { readonly series?: string; readonly registry?: CurrencyRegistry } = {},
): RenderableDocument {
  const registry = options.registry ?? defaultCurrencies
  const locale = draft.locale ?? undefined
  const zero = Money.zero(draft.currency, registry)
  const lines = draft.lines.flatMap((line, index) => {
    const computed = totals.lines[index]
    const quantity = normaliseQuantity(line.quantity, locale)
    const price = parseMoney(line.unitPrice, draft.currency, { locale, registry })
    if (computed?.amount == null || computed.tax === null || quantity === null || !price.ok) {
      return []
    }
    return [
      {
        description: line.description,
        quantity,
        unitPrice: price.value,
        amount: computed.amount,
        tax: computed.tax,
        taxCode: line.taxCode === '' ? null : line.taxCode,
      },
    ]
  })
  const metadata: Record<string, unknown> = { ...draft.metadata }
  if (draft.reference.trim() !== '') metadata.reference = draft.reference.trim()
  if (draft.notes.trim() !== '') metadata.notes = draft.notes.trim()
  if (draft.terms.trim() !== '') metadata.terms = draft.terms.trim()
  return {
    type: draft.type,
    series: options.series ?? draft.series ?? '',
    number: null,
    currency: draft.currency,
    status: 'draft',
    occurredOn: draft.occurredOn,
    dueOn: draft.dueOn,
    subtotal: totals.subtotal,
    tax: totals.tax,
    total: totals.total,
    paid: zero,
    outstanding: totals.total,
    metadata,
    lines,
  }
}
