import { DatabaseSync } from 'node:sqlite'
import { createClient } from '@pimacore/client'
import { Money } from '@pimacore/core'
import { createHttpHandler } from '@pimacore/http'
import {
  approvals,
  catalog,
  createErp,
  documents,
  ledger,
  ctx as makeCtx,
  nodeSqliteExecutor,
  type PimaCoreOperations,
  parties,
  payments,
  settings,
} from 'pimacore'
import { describe, expect, it } from 'vitest'
import {
  computeInvoice,
  createInvoiceDraft,
  draftFromDocument,
  draftToRequest,
  invoiceDraftReducer,
  invoiceView,
  partyBlock,
  renderInvoice,
} from '../src/index'

async function server() {
  const executor = nodeSqliteExecutor(new DatabaseSync(':memory:'))
  const erp = await createErp({
    db: executor,
    modules: [ledger(), parties(), catalog(), approvals(), documents(), payments(), settings()],
  })
  await erp.migrate()
  const context = makeCtx({
    actor: { id: 'u_clerk', type: 'user' },
    permissions: erp.describe().permissions,
  })
  const handler = createHttpHandler(erp, {
    context: () => context,
    transaction: async (work) => {
      await executor.execute('begin')
      try {
        const result = await work(executor)
        await executor.execute('commit')
        return result
      } catch (error) {
        await executor.execute('rollback')
        throw error
      }
    },
  })
  const client = createClient<PimaCoreOperations>({
    baseUrl: 'http://localhost',
    fetch: async (input, init) => handler(new Request(input, init)),
  })
  await client.run('documents.tax_code.create', { code: 'VAT18', name: 'VAT', rateBps: 1800 })
  await client.run('documents.tax_code.create', { code: 'LOW', name: 'Reduced', rateBps: 625 })
  const customer = await client.run('parties.party.create', {
    kind: 'organisation',
    displayName: 'Acme Ltd',
    legalName: 'Acme Holdings Limited',
    taxId: 'TIN-100200',
    roles: ['customer'],
  })
  return { client, customer }
}

/** Deterministic pseudo-random numbers, so a failure reproduces. */
function random(seed: number) {
  let state = BigInt(seed)
  return (max: number) => {
    state = (state * 1_103_515_245n + 12_345n) % 2_147_483_648n
    return Number(state % BigInt(max))
  }
}

describe('invoice builder against the server', () => {
  it('computes exactly the totals the server stores, line by line', async () => {
    const { client, customer } = await server()
    const taxCodes = await client.run('documents.tax_code.list')
    const next = random(42)
    for (let round = 0; round < 25; round += 1) {
      let draft = createInvoiceDraft({
        currency: 'USD',
        partyId: customer.id,
        occurredOn: '2026-05-01',
        lines: 0,
      })
      const count = 1 + next(6)
      for (let i = 0; i < count; i += 1) {
        const quantity =
          [`${1 + next(20)}`, `${next(10)}.${1 + next(999)}`, `0.${1 + next(99)}`][next(3)] ?? '1'
        const price = `${next(5000)}.${String(next(100)).padStart(2, '0')}`
        draft = invoiceDraftReducer(draft, {
          type: 'addLine',
          line: {
            description: `Line ${i}`,
            quantity,
            unitPrice: price,
            taxCode: [null, 'VAT18', 'LOW'][next(3)] ?? null,
          },
        })
      }
      const totals = computeInvoice(draft, { taxCodes })
      expect({ lines: draft.lines.map((line) => line.quantity), issues: totals.issues }).toEqual({
        lines: draft.lines.map((line) => line.quantity),
        issues: [],
      })
      const request = draftToRequest(draft, { taxCodes, idempotencyKey: `round-${round}` })
      const stored = await client.run('documents.document.create', request)
      expect([stored.subtotal.amount, stored.tax.amount, stored.total.amount]).toEqual([
        totals.subtotal.amount,
        totals.tax.amount,
        totals.total.amount,
      ])
      stored.lines.forEach((line, index) => {
        expect(line.amount.amount).toBe(totals.lines[index]?.amount?.amount)
        expect(line.tax.amount).toBe(totals.lines[index]?.tax?.amount)
      })
    }
  })

  it('round-trips notes and terms, renders the stored document, and duplicates it', async () => {
    const { client, customer } = await server()
    const taxCodes = await client.run('documents.tax_code.list')
    const item = await client.run('catalog.item.create', {
      code: 'CONSULT',
      name: 'Beratung',
      unit: 'h',
      unitPrice: Money.of(123_450n, 'EUR'),
      taxCode: 'VAT18',
    })
    let draft = createInvoiceDraft({
      currency: 'EUR',
      partyId: customer.id,
      locale: 'de-DE',
      occurredOn: '2026-05-01',
      lines: 0,
    })
    draft = invoiceDraftReducer(draft, {
      type: 'addItem',
      item,
      quantity: '1,5',
    })
    draft = invoiceDraftReducer(draft, {
      type: 'set',
      patch: {
        dueOn: '2026-05-31',
        notes: 'Danke!',
        terms: 'Zahlbar in 30 Tagen',
        reference: 'PO-77',
      },
    })
    expect(draft.lines[0]?.unitPrice).toBe('1.234,50')
    const totals = computeInvoice(draft, { taxCodes })
    expect(totals.subtotal.toDecimalString()).toBe('1851.75')

    const stored = await client.run(
      'documents.document.create',
      draftToRequest(draft, { taxCodes, idempotencyKey: 'de-1' }),
    )
    expect(stored.metadata).toMatchObject({
      notes: 'Danke!',
      terms: 'Zahlbar in 30 Tagen',
      reference: 'PO-77',
    })

    const buyer = await client.run('parties.party.get', { partyId: customer.id })
    const view = invoiceView(stored, {
      seller: { name: 'Pima GmbH', address: ['Hauptstraße 1', '10115 Berlin'] },
      buyer: partyBlock(buyer),
      locale: 'de-DE',
      taxCodes,
      labels: { titles: { invoice: 'Rechnung' }, total: 'Gesamt' },
    })
    expect(view).toMatchObject({
      title: 'Rechnung',
      number: 'INV-000001',
      due: '31.05.2026',
      reference: 'PO-77',
    })
    const page = renderInvoice(view)
    expect(page).toContain('Rechnung')
    expect(page).toContain('2.185,07\u00a0€')
    expect(page).toContain('Acme Holdings Limited')

    const copy = draftFromDocument(stored, {
      type: 'credit_note',
      locale: 'de-DE',
      occurredOn: '2026-06-01',
    })
    expect(copy).toMatchObject({
      type: 'credit_note',
      partyId: customer.id,
      notes: 'Danke!',
      reference: '',
    })
    expect(copy.lines[0]).toMatchObject({
      quantity: '1,5',
      unitPrice: '1.234,50',
      taxCode: 'VAT18',
    })
    expect(computeInvoice(copy, { taxCodes }).total.equals(totals.total)).toBe(true)
  })
})
