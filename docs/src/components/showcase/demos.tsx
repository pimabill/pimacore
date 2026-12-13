import { Money as MoneyValue } from '@pimacore/core'
import {
  type CreateDocumentRequest,
  classic,
  computeInvoice,
  type DraftTotals,
  defineTheme,
  draftDocument,
  type InvoiceDraft,
  invoiceView,
  modern,
  themes,
} from '@pimacore/invoice'
import { useCallback, useMemo, useState } from 'react'
import { AgingTable } from '@/components/pimacore/aging-table'
import { InvoiceBuilder } from '@/components/pimacore/invoice-builder'
import { InvoicePreview } from '@/components/pimacore/invoice-preview'
import { Money } from '@/components/pimacore/money'
import { MoneyInput } from '@/components/pimacore/money-input'
import { BalanceSheetTable, ProfitAndLossTable } from '@/components/pimacore/statement-table'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import {
  aging,
  balanceSheet,
  items,
  locale,
  parties,
  profitAndLoss,
  sampleDraft,
  seller,
  taxCodes,
} from './data'

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <fieldset className="flex items-center gap-2">
      <legend className="sr-only">{label}</legend>
      <div className="flex gap-1 rounded-lg border bg-background p-1">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={value === option.value}
            onClick={() => onChange(option.value)}
            className={cn(
              'rounded-md px-2.5 py-1 text-xs transition-colors',
              value === option.value
                ? 'bg-muted font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  )
}

const amounts = [
  { label: 'Uganda shilling, en-UG', value: MoneyValue.of(1_250_000n, 'UGX'), locale: 'en-UG' },
  { label: 'US dollar, en-US', value: MoneyValue.of(123_456n, 'USD'), locale: 'en-US' },
  { label: 'Euro, de-DE', value: MoneyValue.of(123_456n, 'EUR'), locale: 'de-DE' },
  { label: 'Kuwaiti dinar, 3 decimals', value: MoneyValue.of(1_234_567n, 'KWD'), locale: 'en-US' },
]

export function MoneyDemo() {
  const [display, setDisplay] = useState<'symbol' | 'code' | 'name'>('symbol')
  const [accounting, setAccounting] = useState(true)
  const refund = MoneyValue.of(-45_000n, 'USD')
  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap gap-3">
        <Segmented
          label="Currency display"
          value={display}
          onChange={setDisplay}
          options={[
            { value: 'symbol', label: 'Symbol' },
            { value: 'code', label: 'Code' },
            { value: 'name', label: 'Name' },
          ]}
        />
        <Segmented
          label="Negatives"
          value={accounting ? 'accounting' : 'sign'}
          onChange={(value) => setAccounting(value === 'accounting')}
          options={[
            { value: 'accounting', label: '(1.00)' },
            { value: 'sign', label: '−1.00' },
          ]}
        />
      </div>
      <dl className="grid divide-y rounded-lg border bg-background">
        {amounts.map((row) => (
          <div key={row.label} className="flex items-baseline justify-between gap-4 px-4 py-2.5">
            <dt className="text-muted-foreground text-sm">{row.label}</dt>
            <dd className="font-medium text-base">
              <Money value={row.value} locale={row.locale} display={display} />
            </dd>
          </div>
        ))}
        <div className="flex items-baseline justify-between gap-4 px-4 py-2.5">
          <dt className="text-muted-foreground text-sm">A refund, with tone</dt>
          <dd className="font-medium text-base">
            <Money value={refund} locale="en-US" display={display} accounting={accounting} tone />
          </dd>
        </div>
      </dl>
    </div>
  )
}

export function MoneyInputDemo() {
  const [typing, setTyping] = useState<'en-US' | 'de-DE' | 'en-UG'>('de-DE')
  const currency = typing === 'en-UG' ? 'UGX' : typing === 'de-DE' ? 'EUR' : 'USD'
  const [value, setValue] = useState<MoneyValue | null>(null)
  return (
    <div className="grid max-w-md gap-5">
      <Segmented
        label="Typing locale"
        value={typing}
        onChange={(next) => {
          setTyping(next)
          setValue(null)
        }}
        options={[
          { value: 'de-DE', label: 'de-DE · EUR' },
          { value: 'en-US', label: 'en-US · USD' },
          { value: 'en-UG', label: 'en-UG · UGX' },
        ]}
      />
      <div className="grid gap-2">
        <Label htmlFor="demo-amount">Amount</Label>
        <MoneyInput
          key={typing}
          id="demo-amount"
          currency={currency}
          locale={typing}
          placeholder={typing === 'de-DE' ? '1.234,50' : typing === 'en-UG' ? '75,000' : '1,234.50'}
          onValueChange={setValue}
        />
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 rounded-lg border bg-background px-4 py-3 font-mono text-xs">
        <dt className="text-muted-foreground">amount</dt>
        <dd>{value ? `${value.amount}n` : '—'}</dd>
        <dt className="text-muted-foreground">currency</dt>
        <dd>{value ? value.currency : currency}</dd>
        <dt className="text-muted-foreground">formatted</dt>
        <dd>{value ? <Money value={value} locale={typing} /> : '—'}</dd>
      </dl>
    </div>
  )
}

export function StatementDemo() {
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="rounded-lg border bg-background px-2 pb-1">
        <ProfitAndLossTable
          report={profitAndLoss}
          locale={locale}
          amountLabel="UGX"
          caption="Profit and loss, 2026"
        />
      </div>
      <div className="rounded-lg border bg-background px-2 pb-1">
        <BalanceSheetTable
          report={balanceSheet}
          locale={locale}
          amountLabel="UGX"
          caption="Balance sheet, 31 Dec 2026"
        />
      </div>
    </div>
  )
}

export function AgingDemo() {
  return (
    <div className="overflow-x-auto rounded-lg border bg-background px-2">
      <AgingTable report={aging} locale={locale} partyLabel="Customer" />
    </div>
  )
}

const draftOnce = sampleDraft()
const accents = ['#0c6a4d', '#1f3a5f', '#7c3aed', '#c2410c', '#16181b']

export function InvoicePreviewDemo() {
  const [template, setTemplate] = useState<'classic' | 'modern'>('classic')
  const [theme, setTheme] = useState<'classic' | 'modern' | 'mono'>('classic')
  const [accent, setAccent] = useState(accents[0] ?? '#0c6a4d')
  const view = useMemo(() => {
    const document = draftDocument(draftOnce, computeInvoice(draftOnce, { taxCodes }), {
      series: 'INV',
    })
    return invoiceView(
      { ...document, status: 'posted', number: '000042' },
      {
        seller,
        buyer: parties[0]?.block ?? { name: '—' },
        locale,
        taxCodes,
        paymentInstructions: ['Stanbic Bank · 9030012345678', 'MTN MoMo · 0772 000 000'],
      },
    )
  }, [])
  const resolved = useMemo(() => defineTheme({ accent }, themes[theme]), [accent, theme])
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          label="Template"
          value={template}
          onChange={setTemplate}
          options={[
            { value: 'classic', label: 'Classic template' },
            { value: 'modern', label: 'Modern template' },
          ]}
        />
        <Segmented
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: 'classic', label: 'Classic' },
            { value: 'modern', label: 'Modern' },
            { value: 'mono', label: 'Mono' },
          ]}
        />
        <fieldset className="flex items-center gap-2">
          <legend className="sr-only">Accent colour</legend>
          {accents.map((colour) => (
            <button
              key={colour}
              type="button"
              aria-pressed={accent === colour}
              aria-label={`Accent ${colour}`}
              onClick={() => setAccent(colour)}
              className={cn(
                'size-5 rounded-full ring-offset-2 ring-offset-background transition',
                accent === colour ? 'ring-2 ring-foreground/50' : 'hover:scale-110',
              )}
              style={{ background: colour }}
            />
          ))}
        </fieldset>
      </div>
      <div className="rounded-lg border bg-muted/60 p-4 sm:p-6">
        <InvoicePreview
          view={view}
          template={template === 'modern' ? modern : classic}
          theme={resolved}
          className="mx-auto max-w-[760px]"
        />
      </div>
    </div>
  )
}

function stringify(request: CreateDocumentRequest): string {
  return JSON.stringify(
    request,
    (_key, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value),
    2,
  )
}

export function InvoiceBuilderDemo() {
  const [request, setRequest] = useState<string | null>(null)
  const [totals, setTotals] = useState<DraftTotals | null>(null)
  const onDraftChange = useCallback((_draft: InvoiceDraft, next: DraftTotals) => {
    setTotals(next)
  }, [])
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <InvoiceBuilder
        initialDraft={sampleDraft()}
        parties={parties}
        taxCodes={taxCodes}
        items={items}
        currencies={['UGX']}
        onDraftChange={onDraftChange}
        onSubmit={async (next) => {
          setRequest(stringify(next))
        }}
      />
      <div className="grid content-start gap-2">
        <p className="font-medium text-sm">What it sends</p>
        <p className="text-muted-foreground text-xs">
          Press the submit button: this is the input for <code>documents.document.create</code>,
          with exact amounts and a one-time idempotency key.
        </p>
        <pre className="max-h-[520px] overflow-auto rounded-lg border bg-background p-3 font-mono text-[11.5px] leading-relaxed">
          {request ??
            (totals ? `// Total so far: ${totals.total.amount}n minor units (UGX)` : '// …')}
        </pre>
      </div>
    </div>
  )
}
