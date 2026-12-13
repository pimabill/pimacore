'use client'

import {
  type ComputeOptions,
  type CreateDocumentRequest,
  computeInvoice,
  type DraftIssue,
  type DraftTotals,
  draftToRequest,
  type InvoiceDraft,
  type InvoiceDraftAction,
  type ItemLike,
  invoiceDraftReducer,
  type TaxCodeLike,
} from '@pimacore/invoice'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'
import { Money } from '@/components/pimacore/money'
import { MoneyInput } from '@/components/pimacore/money-input'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

/** Makes a native select fill its cell; the primitive's wrapper is sized to fit. */
const fill = 'min-w-0 [&_[data-slot=native-select-wrapper]]:w-full'

/**
 * The draft, its reducer and live totals: the state behind the builder, for
 * building your own layout.
 */
export function useInvoiceDraft(initial: InvoiceDraft, options: ComputeOptions = {}) {
  const [draft, dispatch] = React.useReducer(invoiceDraftReducer, initial)
  const { taxCodes, registry } = options
  const totals = React.useMemo(
    () =>
      computeInvoice(draft, {
        ...(taxCodes ? { taxCodes } : {}),
        ...(registry ? { registry } : {}),
      }),
    [draft, taxCodes, registry],
  )
  return { draft, dispatch, totals } as const
}

export interface InvoiceBuilderLabels {
  party: string
  choose: string
  currency: string
  date: string
  due: string
  reference: string
  items: string
  description: string
  quantity: string
  unitPrice: string
  tax: string
  noTax: string
  amount: string
  addLine: string
  addItem: string
  removeLine: string
  notes: string
  terms: string
  subtotal: string
  total: string
  submit: string
  submitting: string
  fix: string
}

export const defaultInvoiceBuilderLabels: InvoiceBuilderLabels = {
  party: 'Customer',
  choose: 'Choose…',
  currency: 'Currency',
  date: 'Date',
  due: 'Due',
  reference: 'Reference',
  items: 'Items',
  description: 'Description',
  quantity: 'Qty',
  unitPrice: 'Unit price',
  tax: 'Tax',
  noTax: 'No tax',
  amount: 'Amount',
  addLine: 'Add line',
  addItem: 'Add item…',
  removeLine: 'Remove line',
  notes: 'Notes',
  terms: 'Terms',
  subtotal: 'Subtotal',
  total: 'Total',
  submit: 'Save draft',
  submitting: 'Saving…',
  fix: 'Fix the highlighted fields to continue.',
}

export interface InvoiceBuilderProps
  extends Omit<React.ComponentProps<'form'>, 'onSubmit' | 'children'> {
  /** Where to start: `createInvoiceDraft(...)` or `draftFromDocument(...)`. */
  initialDraft: InvoiceDraft
  /** Who the document can be for, e.g. from `parties.party.list`. */
  parties: readonly { id: string; name: string }[]
  /** From `documents.tax_code.list`. */
  taxCodes: readonly TaxCodeLike[]
  /** Catalog items for quick adding, e.g. from `catalog.item.list`. */
  items?: readonly ItemLike[]
  /** Currencies to offer. Default: the draft's only. */
  currencies?: readonly string[]
  /**
   * Called with the request for `documents.document.create` once the draft
   * is valid. Throw to show an error; resolve to finish.
   */
  onSubmit?: (request: CreateDocumentRequest, draft: InvoiceDraft) => void | Promise<void>
  /** One per document: keep it stable across re-renders and retries. Default: a new UUID per mount. */
  idempotencyKey?: string
  /** Every change, with live totals, e.g. for a side-by-side preview. */
  onDraftChange?: (draft: InvoiceDraft, totals: DraftTotals) => void
  labels?: Partial<InvoiceBuilderLabels>
}

/** An invoice form with live, exact totals that match what the server stores. */
export function InvoiceBuilder({
  initialDraft,
  parties,
  taxCodes,
  items = [],
  currencies,
  onSubmit,
  idempotencyKey,
  onDraftChange,
  labels: labelOverrides,
  className,
  ...props
}: InvoiceBuilderProps) {
  const labels = { ...defaultInvoiceBuilderLabels, ...labelOverrides }
  const { draft, dispatch, totals } = useInvoiceDraft(initialDraft, { taxCodes })
  const [key] = React.useState(() => idempotencyKey ?? globalThis.crypto.randomUUID())
  const [attempted, setAttempted] = React.useState(false)
  const [pending, setPending] = React.useState(false)
  const [failure, setFailure] = React.useState<string | null>(null)
  const id = React.useId()
  const locale = draft.locale ?? undefined

  React.useEffect(() => {
    onDraftChange?.(draft, totals)
  }, [draft, totals, onDraftChange])

  const issueAt = (path: string): DraftIssue | undefined =>
    attempted ? totals.issues.find((issue) => issue.path === path) : undefined
  const set = (patch: Extract<InvoiceDraftAction, { type: 'set' }>['patch']) =>
    dispatch({ type: 'set', patch })

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAttempted(true)
    setFailure(null)
    if (!totals.valid || !onSubmit) return
    setPending(true)
    try {
      await onSubmit(draftToRequest(draft, { taxCodes, idempotencyKey: key }), draft)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <form
      data-slot="invoice-builder"
      noValidate
      onSubmit={submit}
      className={cn('@container grid gap-6', className)}
      {...props}
    >
      <div className="grid grid-cols-2 gap-4 @3xl:grid-cols-6">
        <Field label={labels.party} htmlFor={`${id}-party`} issue={issueAt('partyId')} wide>
          <div className={fill}>
            <NativeSelect
              id={`${id}-party`}
              className="w-full"
              value={draft.partyId ?? ''}
              aria-invalid={issueAt('partyId') !== undefined}
              onChange={(event) => set({ partyId: event.target.value || null })}
            >
              <NativeSelectOption value="">{labels.choose}</NativeSelectOption>
              {parties.map((party) => (
                <NativeSelectOption key={party.id} value={party.id}>
                  {party.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </Field>
        <Field label={labels.date} htmlFor={`${id}-date`}>
          <Input
            id={`${id}-date`}
            type="date"
            value={draft.occurredOn}
            onChange={(event) => event.target.value && set({ occurredOn: event.target.value })}
          />
        </Field>
        <Field label={labels.due} htmlFor={`${id}-due`} issue={issueAt('dueOn')}>
          <Input
            id={`${id}-due`}
            type="date"
            value={draft.dueOn ?? ''}
            min={draft.occurredOn}
            aria-invalid={issueAt('dueOn') !== undefined}
            onChange={(event) => set({ dueOn: event.target.value || null })}
          />
        </Field>
        <Field label={labels.currency} htmlFor={`${id}-currency`}>
          <div className={fill}>
            <NativeSelect
              id={`${id}-currency`}
              className="w-full"
              value={draft.currency}
              disabled={(currencies ?? [draft.currency]).length < 2}
              onChange={(event) => set({ currency: event.target.value })}
            >
              {(currencies ?? [draft.currency]).map((code) => (
                <NativeSelectOption key={code} value={code}>
                  {code}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </Field>
        <Field label={labels.reference} htmlFor={`${id}-reference`}>
          <Input
            id={`${id}-reference`}
            value={draft.reference}
            onChange={(event) => set({ reference: event.target.value })}
          />
        </Field>
      </div>

      <section className="grid gap-2" aria-label={labels.items}>
        <div className="flex items-baseline justify-between">
          <h3 className="font-medium text-sm">{labels.items}</h3>
          <span className="text-muted-foreground text-xs tabular-nums">{draft.lines.length}</span>
        </div>
        <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
          <div
            aria-hidden="true"
            className="hidden gap-2 border-b bg-muted/50 px-3 py-2 font-medium text-muted-foreground text-sm @2xl:grid @2xl:grid-cols-[minmax(0,1fr)_4.5rem_9.5rem_8rem_7.5rem_2.25rem]"
          >
            <span>{labels.description}</span>
            <span className="text-right">{labels.quantity}</span>
            <span>{labels.unitPrice}</span>
            <span>{labels.tax}</span>
            <span className="text-right">{labels.amount}</span>
            <span />
          </div>
          <ul>
            {draft.lines.map((line, index) => {
              const computed = totals.lines[index]
              const at = (field: string) => issueAt(`lines.${line.key}.${field}`)
              const update = (
                patch: Extract<InvoiceDraftAction, { type: 'updateLine' }>['patch'],
              ) => dispatch({ type: 'updateLine', key: line.key, patch })
              return (
                <li
                  key={line.key}
                  className="grid grid-cols-[4.5rem_minmax(0,1fr)_minmax(0,1fr)_2.25rem] gap-2 border-b p-3 last:border-b-0 @2xl:grid-cols-[minmax(0,1fr)_4.5rem_9.5rem_8rem_7.5rem_2.25rem] @2xl:items-start @2xl:px-3 @2xl:py-2"
                >
                  <Input
                    aria-label={`${labels.description} ${index + 1}`}
                    placeholder={labels.description}
                    className="col-span-3 @2xl:col-span-1"
                    value={line.description}
                    aria-invalid={at('description') !== undefined}
                    onChange={(event) => update({ description: event.target.value })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="@2xl:order-last"
                    aria-label={`${labels.removeLine} ${index + 1}`}
                    onClick={() => dispatch({ type: 'removeLine', key: line.key })}
                  >
                    <Trash2Icon />
                  </Button>
                  <Input
                    aria-label={`${labels.quantity} ${index + 1}`}
                    inputMode="decimal"
                    className="text-right tabular-nums"
                    value={line.quantity}
                    aria-invalid={at('quantity') !== undefined}
                    onChange={(event) => update({ quantity: event.target.value })}
                  />
                  <div className="min-w-0">
                    <MoneyInput
                      aria-label={`${labels.unitPrice} ${index + 1}`}
                      currency={draft.currency}
                      locale={locale}
                      value={line.unitPrice}
                      invalid={at('unitPrice') !== undefined}
                      onChange={(event) => update({ unitPrice: event.target.value })}
                    />
                  </div>
                  <div className={fill}>
                    <NativeSelect
                      aria-label={`${labels.tax} ${index + 1}`}
                      className="w-full"
                      value={line.taxCode ?? ''}
                      aria-invalid={at('taxCode') !== undefined}
                      onChange={(event) => update({ taxCode: event.target.value || null })}
                    >
                      <NativeSelectOption value="">{labels.noTax}</NativeSelectOption>
                      {taxCodes.map((code) => (
                        <NativeSelectOption key={code.code} value={code.code}>
                          {code.name} {code.rateBps / 100}%
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                  <div className="col-span-4 flex items-center justify-end font-medium @2xl:col-span-1 @2xl:h-9">
                    <Money value={computed?.amount} locale={locale} />
                  </div>
                </li>
              )
            })}
          </ul>
          <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-3 py-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => dispatch({ type: 'addLine' })}
            >
              <PlusIcon />
              {labels.addLine}
            </Button>
            {items.length > 0 ? (
              <NativeSelect
                size="sm"
                aria-label={labels.addItem}
                value=""
                onChange={(event) => {
                  const item = items.find((entry) => entry.id === event.target.value)
                  if (item) dispatch({ type: 'addItem', item })
                }}
              >
                <NativeSelectOption value="">{labels.addItem}</NativeSelectOption>
                {items.map((item) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {item.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ) : null}
            {issueAt('lines') ? (
              <p className="text-destructive text-sm">{issueAt('lines')?.message}</p>
            ) : null}
          </div>
        </div>
      </section>

      <div className="grid gap-6 @2xl:grid-cols-[1fr_minmax(16rem,20rem)]">
        <div className="grid gap-4">
          <Field label={labels.notes} htmlFor={`${id}-notes`}>
            <Textarea
              id={`${id}-notes`}
              rows={2}
              value={draft.notes}
              onChange={(event) => set({ notes: event.target.value })}
            />
          </Field>
          <Field label={labels.terms} htmlFor={`${id}-terms`}>
            <Textarea
              id={`${id}-terms`}
              rows={2}
              value={draft.terms}
              onChange={(event) => set({ terms: event.target.value })}
            />
          </Field>
        </div>
        <dl className="grid h-fit gap-2.5 rounded-xl border bg-muted/40 p-5 text-sm">
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">{labels.subtotal}</dt>
            <dd>
              <Money value={totals.subtotal} locale={locale} />
            </dd>
          </div>
          {totals.taxes.map((tax) => (
            <div key={tax.code} className="flex justify-between gap-4">
              <dt className="text-muted-foreground">
                {tax.name} {tax.rateBps / 100}%
              </dt>
              <dd>
                <Money value={tax.tax} locale={locale} />
              </dd>
            </div>
          ))}
          <div className="mt-1 flex items-baseline justify-between gap-4 border-t pt-3">
            <dt className="font-medium">{labels.total}</dt>
            <dd className="font-semibold text-2xl tracking-tight">
              <Money value={totals.total} locale={locale} />
            </dd>
          </div>
        </dl>
      </div>

      {onSubmit ? (
        <div className="flex flex-wrap items-center justify-end gap-3">
          {attempted && !totals.valid ? (
            <p role="status" className="text-destructive text-sm">
              {labels.fix}
            </p>
          ) : null}
          {failure ? (
            <p role="alert" className="text-destructive text-sm">
              {failure}
            </p>
          ) : null}
          <Button type="submit" disabled={pending}>
            {pending ? labels.submitting : labels.submit}
          </Button>
        </div>
      ) : null}
    </form>
  )
}

function Field({
  label,
  htmlFor,
  issue,
  wide = false,
  children,
}: {
  label: string
  htmlFor: string
  issue?: DraftIssue | undefined
  wide?: boolean
  children: React.ReactNode
}) {
  return (
    <div className={cn('grid min-w-0 content-start gap-1.5', wide && 'col-span-2')}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {issue ? <p className="text-destructive text-xs">{issue.message}</p> : null}
    </div>
  )
}
