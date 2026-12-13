// @vitest-environment happy-dom
import { Money } from '@pimacore/core'
import { type CreateDocumentRequest, createInvoiceDraft, invoiceView } from '@pimacore/invoice'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgingTable } from '@/components/pimacore/aging-table'
import { InvoiceBuilder } from '@/components/pimacore/invoice-builder'
import { InvoicePreview } from '@/components/pimacore/invoice-preview'
import { MoneyInput } from '@/components/pimacore/money-input'
import { BalanceSheetTable } from '@/components/pimacore/statement-table'

afterEach(cleanup)

const taxCodes = [{ code: 'VAT18', name: 'VAT', rateBps: 1800 }]

describe('MoneyInput', () => {
  it('reports exact Money as the person types, and explains a bad amount on blur', () => {
    const values: (Money | null)[] = []
    render(
      <MoneyInput
        aria-label="Price"
        currency="USD"
        locale="en-US"
        onValueChange={(value) => values.push(value)}
      />,
    )
    const input = screen.getByLabelText('Price')
    fireEvent.change(input, { target: { value: '1,234.5' } })
    expect(values.at(-1)?.amount).toBe(123450n)
    fireEvent.change(input, { target: { value: '1.005' } })
    expect(values.at(-1)).toBeNull()
    fireEvent.blur(input)
    expect(screen.getByText('USD has 2 decimal places.')).toBeTruthy()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    fireEvent.change(input, { target: { value: '1.01' } })
    expect(screen.queryByText('USD has 2 decimal places.')).toBeNull()
  })
})

describe('InvoiceBuilder', () => {
  it('computes totals live, flags fields on submit, and sends the create request', async () => {
    const submitted: CreateDocumentRequest[] = []
    const onSubmit = vi.fn(async (request: CreateDocumentRequest) => {
      submitted.push(request)
    })
    render(
      <InvoiceBuilder
        initialDraft={createInvoiceDraft({
          currency: 'USD',
          locale: 'en-US',
          occurredOn: '2026-06-01',
        })}
        parties={[{ id: 'p_acme', name: 'Acme Ltd' }]}
        taxCodes={taxCodes}
        items={[
          { id: 'i_host', name: 'Hosting', unitPrice: Money.of(2_500n, 'USD'), taxCode: 'VAT18' },
        ]}
        idempotencyKey="form-1"
        onSubmit={onSubmit}
      />,
    )

    await act(async () => {
      fireEvent.submit(screen.getByRole('button', { name: 'Save draft' }))
    })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByText('Fix the highlighted fields to continue.')).toBeTruthy()
    expect(screen.getByText('Choose who the document is for.')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Customer'), { target: { value: 'p_acme' } })
    fireEvent.change(screen.getByLabelText('Description 1'), { target: { value: 'Design' } })
    fireEvent.change(screen.getByLabelText('Qty 1'), { target: { value: '2.5' } })
    fireEvent.change(screen.getByLabelText('Unit price 1'), { target: { value: '40' } })
    fireEvent.change(screen.getByLabelText('Tax 1'), { target: { value: 'VAT18' } })
    fireEvent.change(screen.getByLabelText('Add item…'), { target: { value: 'i_host' } })

    // 2.5 × 40.00 + 25.00 = 125.00, VAT 18% = 22.50
    expect(screen.getByText('$125.00')).toBeTruthy()
    expect(screen.getByText('$22.50')).toBeTruthy()
    expect(screen.getByText('$147.50')).toBeTruthy()

    await act(async () => {
      fireEvent.submit(screen.getByRole('button', { name: 'Save draft' }))
    })
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      partyId: 'p_acme',
      idempotencyKey: 'form-1',
      lines: [
        {
          description: 'Design',
          quantity: '2.5',
          unitPrice: Money.of(4_000n, 'USD'),
          taxCode: 'VAT18',
        },
        {
          description: 'Hosting',
          itemId: 'i_host',
          quantity: '1',
          unitPrice: Money.of(2_500n, 'USD'),
        },
      ],
    })
  })

  it('shows a server refusal without losing the form', async () => {
    render(
      <InvoiceBuilder
        initialDraft={createInvoiceDraft({
          currency: 'USD',
          locale: 'en-US',
          partyId: 'p1',
          lines: 0,
        })}
        parties={[{ id: 'p1', name: 'One' }]}
        taxCodes={[]}
        onSubmit={async () => {
          throw new Error('Period 2026-06 is closed.')
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add line' }))
    fireEvent.change(screen.getByLabelText('Description 1'), { target: { value: 'Work' } })
    fireEvent.change(screen.getByLabelText('Unit price 1'), { target: { value: '10' } })
    await act(async () => {
      fireEvent.submit(screen.getByRole('button', { name: 'Save draft' }))
    })
    expect(screen.getByRole('alert').textContent).toBe('Period 2026-06 is closed.')
    expect((screen.getByLabelText('Description 1') as HTMLInputElement).value).toBe('Work')
  })
})

describe('report tables', () => {
  it('renders a balance sheet with current earnings inside equity', () => {
    render(
      <BalanceSheetTable
        locale="en-US"
        report={{
          currency: 'USD',
          assets: {
            lines: [
              { accountId: 'a', code: '1000', name: 'Cash', parentId: null, amount: '11800' },
            ],
            total: '11800',
          },
          liabilities: {
            lines: [
              { accountId: 'l', code: '2200', name: 'VAT payable', parentId: null, amount: '1800' },
            ],
            total: '1800',
          },
          equity: { lines: [], total: '0' },
          currentEarnings: '10000',
          totalLiabilitiesAndEquity: '11800',
        }}
      />,
    )
    expect(screen.getByText('Current earnings')).toBeTruthy()
    expect(screen.getByText('Total liabilities and equity')).toBeTruthy()
    expect(screen.getAllByText('$118.00')).toHaveLength(3)
  })

  it('renders aging buckets and totals', () => {
    const onPartyClick = vi.fn()
    render(
      <AgingTable
        locale="en-US"
        onPartyClick={onPartyClick}
        report={{
          buckets: [{ label: 'current' }, { label: '1-30' }],
          rows: [
            {
              partyId: 'p1',
              partyName: 'Acme',
              currency: 'USD',
              amounts: ['0', '5000'],
              total: '5000',
              documents: 1,
            },
          ],
          totals: [{ currency: 'USD', amounts: ['0', '5000'], total: '5000' }],
        }}
      />,
    )
    fireEvent.click(screen.getByText('Acme'))
    expect(onPartyClick).toHaveBeenCalledWith('p1')
    expect(screen.getAllByText('$50.00')).toHaveLength(4)
  })
})

describe('InvoicePreview', () => {
  it('renders the document in an isolated frame', () => {
    const usd = (minor: bigint) => Money.of(minor, 'USD')
    const view = invoiceView(
      {
        type: 'invoice',
        series: 'INV',
        number: '000007',
        currency: 'USD',
        status: 'posted',
        occurredOn: '2026-06-01',
        dueOn: null,
        subtotal: usd(1000n),
        tax: usd(0n),
        total: usd(1000n),
        paid: usd(0n),
        outstanding: usd(1000n),
        metadata: {},
        lines: [
          {
            description: 'Thing',
            quantity: '1',
            unitPrice: usd(1000n),
            amount: usd(1000n),
            tax: usd(0n),
            taxCode: null,
          },
        ],
      },
      { seller: { name: 'Seller' }, buyer: { name: 'Buyer' }, locale: 'en-US' },
    )
    render(<InvoicePreview view={view} />)
    const frame = screen.getByTitle('Invoice INV-000007') as HTMLIFrameElement
    expect(frame.getAttribute('srcdoc')).toContain('$10.00')
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin allow-modals')
    expect(screen.getByRole('button', { name: 'Print' })).toBeTruthy()
  })
})
