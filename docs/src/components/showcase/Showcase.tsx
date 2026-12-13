import { Money } from '@pimacore/core'
import {
  classic,
  createInvoiceDraft,
  type DraftTotals,
  defineTheme,
  draftDocument,
  type InvoiceDraft,
  invoiceView,
  modern,
  themes,
} from '@pimacore/invoice'
import { formatMinor, formatMoney } from '@pimacore/ui-core'
import {
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  HourglassIcon,
  ScaleIcon,
  SettingsIcon,
  UsersIcon,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { AgingTable } from '@/components/pimacore/aging-table'
import { InvoiceBuilder } from '@/components/pimacore/invoice-builder'
import { InvoicePreview } from '@/components/pimacore/invoice-preview'
import { BalanceSheetTable, ProfitAndLossTable } from '@/components/pimacore/statement-table'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { aging, balanceSheet, items, parties, profitAndLoss, seller, taxCodes } from './data'

const locale = 'en-UG'

const views = [
  {
    id: 'invoice',
    nav: 'Invoices',
    icon: FileTextIcon,
    path: 'invoices/new',
    crumb: 'Invoices',
    title: 'New invoice',
    install: 'invoice-builder',
  },
  {
    id: 'statements',
    nav: 'Reports',
    icon: ScaleIcon,
    path: 'reports/2026',
    crumb: 'Reports',
    title: 'Financial statements',
    install: 'statement-table',
  },
  {
    id: 'aging',
    nav: 'Receivables',
    icon: HourglassIcon,
    path: 'receivables/aging',
    crumb: 'Receivables',
    title: 'Aging',
    install: 'aging-table',
  },
] as const
type View = (typeof views)[number]['id']

const accents = ['#1f3a5f', '#0f766e', '#7c3aed', '#c2410c', '#111111']

function initialDraft(): InvoiceDraft {
  return {
    ...createInvoiceDraft({
      currency: 'UGX',
      locale,
      partyId: parties[0]?.id ?? null,
      occurredOn: '2026-06-15',
      dueOn: '2026-07-15',
      lines: 0,
      terms: 'Payment due within 30 days.',
    }),
    reference: 'PO-2291',
    lines: [
      {
        key: 'line-1',
        description: 'Website redesign',
        itemId: null,
        quantity: '1',
        unitPrice: '850,000',
        taxCode: 'VAT18',
      },
      {
        key: 'line-2',
        description: 'Hosting (monthly)',
        itemId: 'i_hosting',
        quantity: '6',
        unitPrice: '75,000',
        taxCode: 'VAT18',
      },
    ],
    nextLine: 3,
  }
}

export default function Showcase({ registryUrl }: { registryUrl: string }) {
  const [view, setView] = useState<View>('invoice')
  // #components-statements or #components-aging opens that view.
  useEffect(() => {
    const wanted = window.location.hash.replace('#components-', '')
    const match = views.find((entry) => entry.id === wanted)
    if (match) setView(match.id)
  }, [])
  const current = views.find((entry) => entry.id === view) ?? views[0]
  const command = `npx shadcn add ${registryUrl}/${current.install}.json`

  return (
    <div className="grid gap-4">
      <div className="pc-showcase overflow-hidden rounded-2xl border shadow-2xl">
        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-3 border-b bg-muted/70 px-4 py-2.5">
          <div className="flex gap-1.5" aria-hidden="true">
            <span className="size-3 rounded-full bg-red-400/80" />
            <span className="size-3 rounded-full bg-amber-400/80" />
            <span className="size-3 rounded-full bg-emerald-400/80" />
          </div>
          <div className="mx-auto w-full max-w-md truncate rounded-md border bg-background px-3 py-1 text-center text-muted-foreground text-xs">
            books.example.com/{current.path}
          </div>
          <span className="w-12" />
        </div>

        <div className="flex">
          <aside className="hidden w-56 shrink-0 flex-col gap-6 border-r bg-muted/30 p-4 lg:flex">
            <div className="flex items-center gap-2.5 px-2">
              <span className="grid size-8 place-items-center rounded-lg bg-primary font-bold text-primary-foreground text-sm">
                P
              </span>
              <div className="leading-tight">
                <p className="font-semibold">Pima Studio</p>
                <p className="text-muted-foreground text-xs">Kampala · UGX</p>
              </div>
            </div>
            <nav aria-label="Showcase" className="grid gap-0.5">
              {views.map((entry) => (
                <NavItem
                  key={entry.id}
                  icon={<entry.icon />}
                  active={view === entry.id}
                  onClick={() => setView(entry.id)}
                >
                  {entry.nav}
                </NavItem>
              ))}
              <NavItem icon={<UsersIcon />} disabled>
                Customers
              </NavItem>
              <NavItem icon={<SettingsIcon />} disabled>
                Settings
              </NavItem>
            </nav>
          </aside>

          <div className="min-w-0 flex-1">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4 sm:px-6">
              <div className="grid gap-0.5">
                <p className="text-muted-foreground text-xs">
                  {current.crumb} <span aria-hidden="true">/</span> {current.title}
                </p>
                <div className="flex items-center gap-2">
                  <h3 className="font-semibold text-lg tracking-tight">{current.title}</h3>
                  {view === 'invoice' ? <Badge variant="secondary">Draft</Badge> : null}
                  {view === 'statements' ? <Badge variant="secondary">FY 2026</Badge> : null}
                </div>
              </div>
              <div className="flex gap-1 rounded-lg border p-1 lg:hidden" role="tablist">
                {views.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="tab"
                    aria-selected={view === entry.id}
                    onClick={() => setView(entry.id)}
                    className={cn(
                      'rounded-md px-2.5 py-1 text-xs',
                      view === entry.id ? 'bg-muted font-medium' : 'text-muted-foreground',
                    )}
                  >
                    {entry.nav}
                  </button>
                ))}
              </div>
            </header>
            <div className="p-5 sm:p-6">
              {view === 'invoice' ? <InvoiceScreen /> : null}
              {view === 'statements' ? <StatementsScreen /> : null}
              {view === 'aging' ? <AgingScreen /> : null}
            </div>
          </div>
        </div>
      </div>
      <CopyCommand command={command} />
    </div>
  )
}

function InvoiceScreen() {
  const [state, setState] = useState<{ draft: InvoiceDraft; totals: DraftTotals } | null>(null)
  const [template, setTemplate] = useState<'classic' | 'modern'>('modern')
  const [accent, setAccent] = useState(accents[1] ?? '#0f766e')
  const [saved, setSaved] = useState<string | null>(null)
  const onDraftChange = useCallback((draft: InvoiceDraft, totals: DraftTotals) => {
    setState({ draft, totals })
    setSaved(null)
  }, [])

  const preview = useMemo(() => {
    if (state === null) return null
    const party = parties.find((entry) => entry.id === state.draft.partyId)
    return invoiceView(draftDocument(state.draft, state.totals, { series: 'INV' }), {
      seller,
      buyer: party?.block ?? { name: '—' },
      locale,
      taxCodes,
      paymentInstructions: ['Stanbic Bank · 9030012345678', 'MTN MoMo · 0772 000 000'],
    })
  }, [state])
  const theme = useMemo(
    () => defineTheme({ accent }, template === 'modern' ? themes.modern : themes.classic),
    [accent, template],
  )

  return (
    <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <div className="grid content-start gap-3">
        <InvoiceBuilder
          initialDraft={initialDraft()}
          parties={parties}
          taxCodes={taxCodes}
          items={items}
          currencies={['UGX']}
          onDraftChange={onDraftChange}
          onSubmit={async (request) => {
            setSaved(
              `Ready: documents.document.create with ${request.lines.length} lines and a one-time idempotency key.`,
            )
          }}
        />
        {saved ? (
          <p
            role="status"
            className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800 text-sm"
          >
            <CheckIcon className="size-4" />
            {saved}
          </p>
        ) : null}
      </div>
      <div className="grid content-start gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex gap-1 rounded-lg border p-1">
            {(['classic', 'modern'] as const).map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={template === name}
                onClick={() => setTemplate(name)}
                className={cn(
                  'rounded-md px-3 py-1 text-sm capitalize transition-colors',
                  template === name
                    ? 'bg-muted font-medium'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {name}
              </button>
            ))}
          </div>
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
                  'size-6 rounded-full ring-offset-2 ring-offset-background transition',
                  accent === colour ? 'ring-2 ring-foreground/50' : 'hover:scale-110',
                )}
                style={{ background: colour }}
              />
            ))}
          </fieldset>
        </div>
        <div className="max-h-[780px] overflow-auto rounded-xl border bg-muted/50 p-4">
          {preview ? (
            <InvoicePreview
              view={preview}
              template={template === 'modern' ? modern : classic}
              theme={theme}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}

function StatementsScreen() {
  const net = Money.of(profitAndLoss.netIncome, 'UGX')
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Panel
        title="Profit and loss"
        description="1 Jan – 31 Dec 2026"
        figure={formatMoney(net, { locale })}
        figureLabel="Net income"
        positive
      >
        <ProfitAndLossTable report={profitAndLoss} locale={locale} amountLabel="UGX" />
      </Panel>
      <Panel
        title="Balance sheet"
        description="As of 31 Dec 2026"
        figure={formatMinor(balanceSheet.assets.total, 'UGX', { locale })}
        figureLabel="Total assets"
        badge="Balanced"
      >
        <BalanceSheetTable report={balanceSheet} locale={locale} amountLabel="UGX" />
      </Panel>
    </div>
  )
}

function AgingScreen() {
  const total = BigInt(aging.totals[0]?.total ?? '0')
  const overdue = (aging.totals[0]?.amounts ?? [])
    .slice(1)
    .reduce((sum, amount) => sum + BigInt(amount), 0n)
  const share = total === 0n ? 0 : Number((overdue * 1000n) / total) / 10
  const figures = [
    { label: 'Outstanding', value: formatMinor(total, 'UGX', { locale }) },
    { label: 'Overdue', value: formatMinor(overdue, 'UGX', { locale }), warn: true },
    { label: 'Overdue share', value: `${share}%` },
    {
      label: 'Open invoices',
      value: String(aging.rows.reduce((sum, row) => sum + row.documents, 0)),
    },
  ]
  return (
    <div className="grid gap-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {figures.map((figure) => (
          <div key={figure.label} className="rounded-xl border bg-card p-4 shadow-xs">
            <p className="text-muted-foreground text-xs">{figure.label}</p>
            <p
              className={cn(
                'mt-1 font-semibold text-xl tracking-tight tabular-nums',
                figure.warn && 'text-amber-700',
              )}
            >
              {figure.value}
            </p>
          </div>
        ))}
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card px-2 shadow-xs">
        <AgingTable report={aging} locale={locale} partyLabel="Customer" />
      </div>
    </div>
  )
}

function Panel({
  title,
  description,
  figure,
  figureLabel,
  positive = false,
  badge,
  children,
}: {
  title: string
  description: string
  figure: string
  figureLabel: string
  positive?: boolean
  badge?: string
  children: ReactNode
}) {
  return (
    <section className="grid content-start overflow-hidden rounded-xl border bg-card shadow-xs">
      <div className="flex items-start justify-between gap-4 border-b bg-muted/30 px-5 py-4">
        <div>
          <div className="flex items-center gap-2">
            <h4 className="font-semibold">{title}</h4>
            {badge ? (
              <Badge variant="outline" className="gap-1 text-emerald-700">
                <CheckIcon />
                {badge}
              </Badge>
            ) : null}
          </div>
          <p className="text-muted-foreground text-xs">{description}</p>
        </div>
        <div className="text-right">
          <p className="text-muted-foreground text-xs">{figureLabel}</p>
          <p
            className={cn(
              'font-semibold text-lg tracking-tight tabular-nums',
              positive && 'text-emerald-700',
            )}
          >
            {figure}
          </p>
        </div>
      </div>
      <div className="px-3 pb-2">{children}</div>
    </section>
  )
}

function NavItem({
  icon,
  active = false,
  disabled = false,
  onClick,
  children,
}: {
  icon: ReactNode
  active?: boolean
  disabled?: boolean
  onClick?: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        'flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors [&_svg]:size-4',
        active
          ? 'bg-background font-medium text-foreground shadow-xs ring-1 ring-border'
          : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
        disabled && 'cursor-default opacity-50 hover:bg-transparent hover:text-muted-foreground',
      )}
    >
      {icon}
      {children}
    </button>
  )
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="pc-showcase mx-auto flex w-full max-w-3xl items-center gap-3 rounded-xl border bg-muted/80 py-1.5 pr-1.5 pl-4">
      <code className="min-w-0 flex-1 truncate font-mono text-[13px]">
        <span className="select-none text-muted-foreground">$ </span>
        {command}
      </code>
      <button
        type="button"
        onClick={async () => {
          await navigator.clipboard.writeText(command)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        }}
        className="flex shrink-0 items-center gap-1.5 rounded-lg border bg-background px-3 py-1.5 font-medium text-xs shadow-xs [&_svg]:size-3.5"
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}
