import { Money } from '@pimacore/core'
import {
  createInvoiceDraft,
  type InvoiceDraft,
  type ItemLike,
  type PartyBlock,
  type TaxCodeLike,
} from '@pimacore/invoice'
import type { AgingReportLike, BalanceSheetLike, ProfitAndLossLike } from '@pimacore/ui-core'

export const locale = 'en-UG'

const ugx = (amount: bigint) => Money.of(amount, 'UGX')

export const seller: PartyBlock = {
  name: 'Pima Studio Ltd',
  address: ['Plot 14, Kampala Road', 'Kampala, Uganda'],
  email: 'billing@pimastudio.example',
  taxId: '1000123456',
}

export const parties: { id: string; name: string; block: PartyBlock }[] = [
  {
    id: 'p_acme',
    name: 'Acme Uganda',
    block: {
      name: 'Acme Uganda',
      legalName: 'Acme Uganda Limited',
      address: ['Plot 3, Lumumba Avenue', 'Kampala'],
      taxId: '1000987654',
    },
  },
  {
    id: 'p_coffee',
    name: 'Kampala Coffee Co',
    block: {
      name: 'Kampala Coffee Co',
      address: ['Bukoto Street 22', 'Kampala'],
      email: 'accounts@coffee.example',
    },
  },
  {
    id: 'p_nile',
    name: 'Nile Logistics',
    block: { name: 'Nile Logistics', address: ['Jinja Road', 'Jinja'], taxId: '1000555222' },
  },
]

export const taxCodes: TaxCodeLike[] = [
  { code: 'VAT18', name: 'VAT', rateBps: 1800 },
  { code: 'EXEMPT', name: 'Exempt', rateBps: 0 },
]

export const items: ItemLike[] = [
  { id: 'i_hosting', name: 'Hosting (monthly)', unitPrice: ugx(75_000n), taxCode: 'VAT18' },
  { id: 'i_support', name: 'Support hour', unitPrice: ugx(60_000n), taxCode: 'VAT18' },
  { id: 'i_training', name: 'Staff training (day)', unitPrice: ugx(450_000n), taxCode: 'EXEMPT' },
]

const line = (
  accountId: string,
  code: string,
  name: string,
  amount: string,
  parentId: string | null = null,
) => ({
  accountId,
  code,
  name,
  parentId,
  amount,
})

export const profitAndLoss: ProfitAndLossLike = {
  currency: 'UGX',
  income: {
    lines: [
      line('a4000', '4000', 'Consulting revenue', '9850000'),
      line('a4100', '4100', 'Hosting revenue', '2400000'),
      line('a4900', '4900', 'Refunds', '-150000'),
    ],
    total: '12100000',
  },
  expenses: {
    lines: [
      line('a5000', '5000', 'Salaries', '6200000'),
      line('a5100', '5100', 'Rent', '1800000'),
      line('a5200', '5200', 'Internet', '360000'),
      line('a5210', '5210', 'Mobile data', '140000', 'a5200'),
    ],
    total: '8500000',
  },
  netIncome: '3600000',
}

export const balanceSheet: BalanceSheetLike = {
  currency: 'UGX',
  assets: {
    lines: [
      line('a1010', '1010', 'Bank', '7950000'),
      line('a1020', '1020', 'Mobile money', '1210000'),
      line('a1200', '1200', 'Receivables', '4640000'),
    ],
    total: '13800000',
  },
  liabilities: {
    lines: [
      line('a2100', '2100', 'Payables', '1450000'),
      line('a2200', '2200', 'VAT payable', '1250000'),
    ],
    total: '2700000',
  },
  equity: { lines: [line('a3000', '3000', 'Share capital', '7500000')], total: '7500000' },
  currentEarnings: '3600000',
  totalLiabilitiesAndEquity: '13800000',
}

export const aging: AgingReportLike = {
  buckets: [
    { label: 'Current' },
    { label: '1–30' },
    { label: '31–60' },
    { label: '61–90' },
    { label: 'Over 90' },
  ],
  rows: [
    {
      partyId: 'p_acme',
      partyName: 'Acme Uganda',
      currency: 'UGX',
      amounts: ['1711000', '0', '0', '0', '0'],
      total: '1711000',
      documents: 1,
    },
    {
      partyId: 'p_coffee',
      partyName: 'Kampala Coffee Co',
      currency: 'UGX',
      amounts: ['0', '850000', '420000', '0', '0'],
      total: '1270000',
      documents: 2,
    },
    {
      partyId: 'p_nile',
      partyName: 'Nile Logistics',
      currency: 'UGX',
      amounts: ['640000', '0', '0', '0', '1019000'],
      total: '1659000',
      documents: 3,
    },
  ],
  totals: [
    { currency: 'UGX', amounts: ['2351000', '850000', '420000', '0', '1019000'], total: '4640000' },
  ],
}

/** A draft with two lines, one of them from the catalog. */
export function sampleDraft(): InvoiceDraft {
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
