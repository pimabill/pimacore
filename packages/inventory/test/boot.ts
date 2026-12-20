import { approvals } from '@pimacore/approvals'
import { audit } from '@pimacore/audit'
import { catalog } from '@pimacore/catalog'
import { type Actor, type Ctx, type Erp, Money } from '@pimacore/core'
import { documents } from '@pimacore/documents'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import { settings } from '@pimacore/settings'
import { bootErp, openSqlite, type TestDatabase } from '@pimacore/test-kit'
import { inventory } from '../src/index'

export function buildInventoryModules() {
  return [
    audit(),
    parties(),
    catalog(),
    approvals(),
    ledger(),
    documents(),
    settings(),
    inventory(),
  ] as const
}

export type InventoryErp = Erp<ReturnType<typeof buildInventoryModules>>

export const PERMISSIONS: readonly string[] = [
  'inventory.read',
  'inventory.write',
  'inventory.adjust',
  'inventory.write_off',
  'documents.read',
  'documents.write',
  'documents.submit',
  'documents.post',
  'documents.void',
  'documents.approve',
  'parties.read',
  'parties.write',
  'catalog.read',
  'catalog.write',
  'approvals.read',
  'approvals.rules',
  'settings.read',
  'settings.write',
  'ledger.read',
  'ledger.post',
  'ledger.reverse',
  'ledger.account.write',
  'ledger.period.write',
  'ledger.period.close',
  'ledger.period.reopen',
]

export function storeCtx(
  actorId = 'u_storekeeper',
  permissions: readonly string[] = PERMISSIONS,
): Ctx {
  const actor: Actor = { id: actorId, type: 'user', displayName: actorId }
  return { tenantId: 't_shop', actor, permissions: new Set(permissions) }
}

export async function bootInventory(
  db: TestDatabase = openSqlite(),
): Promise<{ erp: InventoryErp; db: TestDatabase }> {
  const erp = await bootErp({ db, modules: buildInventoryModules() })
  return { erp, db }
}

export interface Shop {
  readonly accounts: Record<
    | 'bank'
    | 'inventory'
    | 'cogs'
    | 'adjust'
    | 'purchases'
    | 'clearing'
    | 'shortage'
    | 'receivable'
    | 'revenue'
    | 'vat'
    | 'payable',
    string
  >
  readonly locations: { readonly kampala: string; readonly jinja: string }
  readonly items: { readonly router: string; readonly cable: string; readonly support: string }
  readonly customer: string
  readonly supplier: string
}

/** A small IT reseller: routers by the unit, cable by the metre, support as a service. */
export async function setUpShop(erp: InventoryErp, ctx: Ctx): Promise<Shop> {
  const account = async (
    code: string,
    name: string,
    type: 'asset' | 'liability' | 'income' | 'expense',
  ) =>
    (
      await erp.ledger.createAccount(ctx, {
        code,
        name,
        type,
        normalBalance: type === 'asset' || type === 'expense' ? 'debit' : 'credit',
        currency: 'UGX',
      })
    ).id
  const accounts = {
    bank: await account('1010', 'Bank', 'asset'),
    receivable: await account('1100', 'Trade receivables', 'asset'),
    inventory: await account('1300', 'Stock on hand', 'asset'),
    payable: await account('2000', 'Trade payables', 'liability'),
    clearing: await account('2300', 'Stock shortfall clearing', 'liability'),
    vat: await account('2200', 'VAT payable', 'liability'),
    revenue: await account('4000', 'Sales', 'income'),
    cogs: await account('5000', 'Cost of sales', 'expense'),
    adjust: await account('5100', 'Stock losses and gains', 'expense'),
    purchases: await account('5200', 'Purchases', 'expense'),
    shortage: await account('5300', 'Stock shortages', 'expense'),
  }
  await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-06-30' })
  await erp.ledger.createPeriod(ctx, { startsOn: '2026-07-01', endsOn: '2026-12-31' })
  await erp.documents.createTaxCode(ctx, { code: 'VAT18', name: 'VAT 18%', rateBps: 1800 })
  await erp.documents.createPostingRule(ctx, {
    documentType: 'invoice',
    legs: [
      { role: 'receivable', accountId: accounts.receivable, direction: 'debit' },
      { role: 'revenue', accountId: accounts.revenue, direction: 'credit' },
      { role: 'tax', accountId: accounts.vat, direction: 'credit' },
    ],
  })
  await erp.documents.createPostingRule(ctx, {
    documentType: 'bill',
    legs: [
      { role: 'expense', accountId: accounts.purchases, direction: 'debit' },
      { role: 'tax_input', accountId: accounts.vat, direction: 'debit' },
      { role: 'payable', accountId: accounts.payable, direction: 'credit' },
    ],
  })
  await erp.approvals.createRule(ctx, {
    entityType: 'document',
    threshold: Money.of(100_000_000n, 'UGX'),
    approverCount: 1,
    roles: [],
  })

  const kampala = await erp.inventory.createLocation(ctx, {
    code: 'KLA',
    name: 'Kampala store, Nkrumah Road',
  })
  const jinja = await erp.inventory.createLocation(ctx, { code: 'JJA', name: 'Jinja branch' })
  await erp.settings.set(ctx, 'inventory.asset_account_id', accounts.inventory)
  await erp.settings.set(ctx, 'inventory.cogs_account_id', accounts.cogs)
  await erp.settings.set(ctx, 'inventory.adjustment_account_id', accounts.adjust)
  await erp.settings.set(ctx, 'inventory.purchases_account_id', accounts.purchases)
  await erp.settings.set(ctx, 'inventory.shortfall_clearing_account_id', accounts.clearing)
  await erp.settings.set(ctx, 'inventory.shortage_account_id', accounts.shortage)
  await erp.settings.set(ctx, 'inventory.default_location_id', kampala.id)

  const router = await erp.catalog.create(ctx, {
    code: 'HW-RTR',
    name: 'MikroTik hAP ax² router',
    unit: 'unit',
    unitPrice: Money.of(450_000n, 'UGX'),
    taxCode: 'VAT18',
  })
  const cable = await erp.catalog.create(ctx, {
    code: 'HW-CBL',
    name: 'Cat6 UTP cable',
    unit: 'metre',
    unitPrice: Money.of(2_500n, 'UGX'),
    taxCode: 'VAT18',
  })
  const support = await erp.catalog.create(ctx, {
    code: 'SVC-SUP',
    name: 'On-site support, per hour',
    unit: 'hour',
    unitPrice: Money.of(150_000n, 'UGX'),
    taxCode: 'VAT18',
    kind: 'service',
  })
  await erp.inventory.track(ctx, router.id)
  await erp.inventory.track(ctx, cable.id)

  const customer = await erp.parties.create(ctx, {
    kind: 'organisation',
    displayName: 'Mengo Diagnostics Centre',
    roles: ['customer'],
  })
  const supplier = await erp.parties.create(ctx, {
    kind: 'organisation',
    displayName: 'Kampala Computer Traders',
    roles: ['supplier'],
  })
  return {
    accounts,
    locations: { kampala: kampala.id, jinja: jinja.id },
    items: { router: router.id, cable: cable.id, support: support.id },
    customer: customer.id,
    supplier: supplier.id,
  }
}
