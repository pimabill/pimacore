---
title: Components
description: shadcn components for PimaCore - invoice builder, invoice preview, statements, aging, money input - that you install with one command and own.
---

PimaCore's React components are published as a [shadcn](https://ui.shadcn.com) registry. They install as source files into your project, styled with your Tailwind theme, so you can change anything. They are built on `@pimacore/invoice`, `@pimacore/ui-core` and `@pimacore/client`, which install alongside.

Try each one live, with its props, on the [component page](/components/).

You need a React project with Tailwind CSS and shadcn set up (`npx shadcn init`).

## Install

```bash
# One component, with what it needs
npx shadcn add https://core.pimabill.com/r/invoice-builder.json

# Everything
npx shadcn add https://core.pimabill.com/r/all.json
```

Files land in `components/pimacore/`. The shadcn primitives they use (button, input, table and so on) are added to `components/ui/` if you do not have them.

| Component | Install | What it is |
| --- | --- | --- |
| `InvoiceBuilder`, `useInvoiceDraft` | `invoice-builder` | Invoice form: party, dates, lines, catalog items, taxes, notes, live totals, issues per field |
| `InvoicePreview` | `invoice-preview` | A document as it prints, with your template and theme, and a print button |
| `ProfitAndLossTable`, `BalanceSheetTable`, `StatementTable` | `statement-table` | Financial statements, accounts nested under their parent |
| `AgingTable` | `aging-table` | Receivables or payables by party and days overdue |
| `MoneyInput` | `money-input` | Amount field: locale separators, currency shown, exact `Money` out |
| `Money` | `money` | An amount, formatted for the locale, in tabular figures |
| `PimaCoreProvider`, `useOperation`, `useCommand` | `pimacore-provider` | Typed hooks on TanStack Query |

## Connect to your server

The components take data as props, so they work with any data layer. With the provider, `useOperation` and `useCommand` fetch through the [typed client](../client/) and [TanStack Query](https://tanstack.com/query):

```tsx
import { createClient } from '@pimacore/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PimaCoreOperations } from 'pimacore'
import { PimaCoreProvider } from '@/components/pimacore/pimacore-provider'

const queryClient = new QueryClient()
const client = createClient<PimaCoreOperations>({ baseUrl: '/api/erp' })

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <PimaCoreProvider client={client}>{children}</PimaCoreProvider>
    </QueryClientProvider>
  )
}
```

`useCommand` refetches every PimaCore query when a command succeeds, since a command can change what any of them returns. If your server installs only some modules, narrow the `Operations` type at the top of `pimacore-provider.tsx`.

## Invoice builder

```tsx
import { createInvoiceDraft } from '@pimacore/invoice'
import { InvoiceBuilder } from '@/components/pimacore/invoice-builder'
import { useCommand, useOperation } from '@/components/pimacore/pimacore-provider'

export function NewInvoice() {
  const parties = useOperation('parties.party.list', { role: 'customer' })
  const taxCodes = useOperation('documents.tax_code.list')
  const items = useOperation('catalog.item.list')
  const create = useCommand('documents.document.create')

  if (!parties.data || !taxCodes.data || !items.data) return null
  return (
    <InvoiceBuilder
      initialDraft={createInvoiceDraft({ currency: 'UGX', locale: 'en-UG' })}
      parties={parties.data.map((party) => ({ id: party.id, name: party.displayName }))}
      taxCodes={taxCodes.data}
      items={items.data}
      onSubmit={(request) => create.mutateAsync(request).then((document) => open(document.id))}
    />
  )
}
```

The totals it shows are computed with the server's own rules, so what the person sees is what posts. On submit it sends the request for `documents.document.create` with an idempotency key made when the form mounts, so a double click cannot create two invoices. A server refusal, such as a closed period, shows above the button and keeps the form as it was.

To lay the form out your own way, use `useInvoiceDraft(initialDraft, { taxCodes })`: it returns the draft, its `dispatch` and the live totals. See [Invoice builder and templates](../invoices/) for the actions.

## Live preview

`onDraftChange` reports every edit with the totals. `draftDocument` turns them into a document to preview before saving:

```tsx
const [state, setState] = useState<{ draft: InvoiceDraft; totals: DraftTotals }>()

<InvoiceBuilder {...props} onDraftChange={(draft, totals) => setState({ draft, totals })} />

{state ? (
  <InvoicePreview
    view={invoiceView(draftDocument(state.draft, state.totals), { seller, buyer, locale: 'en-UG', taxCodes })}
    template={modern}
    theme={defineTheme({ accent: brand.colour }, themes.modern)}
  />
) : null}
```

The preview renders in a sandboxed frame, so the document's styles and your app's never mix, and its print button prints or saves the page as a PDF.

## Statements and aging

```tsx
const sheet = useOperation('ledger.report.balance_sheet', { asOf: '2026-12-31', currency: 'UGX' })
const aging = useOperation('documents.report.aging', { kind: 'receivable' })

<BalanceSheetTable report={sheet.data} locale="en-UG" onAccountClick={(row) => openLedger(row.accountId)} />
<AgingTable report={aging.data} locale="en-UG" onPartyClick={openStatement} />
```

Every label is a prop, for translation or your own wording.
