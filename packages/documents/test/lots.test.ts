import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { bootDocuments, documentsCtx } from './boot'

const ugx = (amount: bigint) => Money.of(amount, 'UGX')

describe('lot and expiry on bill lines', () => {
  it('stores them with the line, changes them with the draft, and refuses them elsewhere', async () => {
    const { erp, documents } = await bootDocuments()
    const ctx = documentsCtx()
    const supplier = await erp.parties.create(ctx, {
      kind: 'organisation',
      displayName: 'Medical Stores Ltd',
      roles: ['supplier', 'customer'],
    })
    const item = await erp.catalog.create(ctx, {
      code: 'AMOX',
      name: 'Amoxicillin 500mg',
      unit: 'box',
      unitPrice: ugx(8_000n),
    })
    const base = { partyId: supplier.id, currency: 'UGX', occurredOn: '2026-08-10' }
    const line = (extra: Record<string, unknown> = {}) => ({
      description: 'Amoxicillin',
      itemId: item.id,
      quantity: '20',
      unitPrice: ugx(5_000n),
      ...extra,
    })

    const bill = await documents.createDraft(ctx, 'bill', {
      ...base,
      idempotencyKey: 'bill-1',
      lines: [line({ lot: ' AX-1 ', expiresOn: '2027-03-31' }), line()],
    })
    expect(bill.lines.map((entry) => [entry.lot, entry.expiresOn])).toEqual([
      ['AX-1', '2027-03-31'],
      [null, null],
    ])

    // The same request again is the same draft; the same key with another lot is not.
    const again = await documents.createDraft(ctx, 'bill', {
      ...base,
      idempotencyKey: 'bill-1',
      lines: [line({ lot: 'AX-1', expiresOn: '2027-03-31' }), line()],
    })
    expect(again.id).toBe(bill.id)
    await expect(
      documents.createDraft(ctx, 'bill', {
        ...base,
        idempotencyKey: 'bill-1',
        lines: [line({ lot: 'AX-2', expiresOn: '2027-03-31' }), line()],
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

    // Changing only the lot is a change to the draft.
    const edited = await documents.updateDraft(ctx, bill.id, {
      lines: [line({ lot: 'AX-2', expiresOn: '2027-06-30' }), line()],
    })
    expect(edited.lines.map((entry) => [entry.lot, entry.expiresOn])).toEqual([
      ['AX-2', '2027-06-30'],
      [null, null],
    ])
    expect((await documents.get(ctx, bill.id)).lines[0]).toMatchObject({ lot: 'AX-2' })

    const refused = async (type: 'invoice' | 'quote' | 'bill', lines: object[], key: string) =>
      expect(
        documents.createDraft(ctx, type, { ...base, idempotencyKey: key, lines: lines as never }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // Only a bill receives stock into a lot.
    await refused('invoice', [line({ lot: 'AX-1' })], 'inv-lot')
    await refused('quote', [line({ lot: 'AX-1' })], 'quote-lot')
    // An expiry belongs to a lot, a lot code is not empty, and a lot belongs to an item.
    await refused('bill', [line({ expiresOn: '2027-03-31' })], 'bill-expiry-only')
    await refused('bill', [line({ lot: '  ' })], 'bill-blank-lot')
    await refused('bill', [line({ itemId: null, lot: 'AX-1' })], 'bill-no-item')
  })
})
