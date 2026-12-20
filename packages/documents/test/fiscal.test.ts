import { approvals } from '@pimacore/approvals'
import { audit } from '@pimacore/audit'
import { catalog } from '@pimacore/catalog'
import { FixedClock, Money, type OutboxEvent } from '@pimacore/core'
import { ledger } from '@pimacore/ledger'
import { parties } from '@pimacore/parties'
import { createOutboxRelay } from '@pimacore/storage'
import {
  bootErp,
  engineUrls,
  openMysql,
  openPostgres,
  openSqlite,
  type TestDatabase,
} from '@pimacore/test-kit'
import { describe, expect, it } from 'vitest'
import { documents } from '../src/index'
import { DOCUMENTS_PERMISSIONS, documentsCtx, settlement } from './boot'

const ugx = (amount: bigint) => Money.of(amount, 'UGX')
const ctx = documentsCtx('u_clerk', [...DOCUMENTS_PERMISSIONS, 'documents.fiscal'], 't_fiscal')

async function exercise(db: TestDatabase): Promise<void> {
  const clock = new FixedClock('2026-05-04T09:00:00.000Z')
  try {
    const erp = await bootErp({
      db,
      modules: [audit(), parties(), catalog(), approvals(), ledger(), documents(), settlement()],
      clock,
    })
    const account = (code: string, type: 'asset' | 'income') =>
      erp.ledger.createAccount(ctx, {
        code,
        name: code,
        type,
        normalBalance: type === 'asset' ? 'debit' : 'credit',
        currency: 'UGX',
      })
    const receivable = await account('1200', 'asset')
    const revenue = await account('4000', 'income')
    await erp.ledger.createPeriod(ctx, { startsOn: '2026-01-01', endsOn: '2026-12-31' })
    await erp.documents.createPostingRule(ctx, {
      documentType: 'invoice',
      legs: [
        { role: 'receivable', accountId: receivable.id, direction: 'debit' },
        { role: 'revenue', accountId: revenue.id, direction: 'credit' },
      ],
    })
    const customer = await erp.parties.create(ctx, {
      kind: 'person',
      displayName: 'Amina',
      roles: ['customer'],
    })
    let key = 0
    const invoice = async () => {
      key += 1
      return erp.documents.issue(ctx, 'invoice', {
        partyId: customer.id,
        currency: 'UGX',
        occurredOn: '2026-05-04',
        idempotencyKey: `fiscal-${key}`,
        lines: [{ description: 'Fees', quantity: '1', unitPrice: ugx(10_000n) }],
      })
    }
    const timeline = async (id: string) =>
      (await erp.audit.timeline(ctx, 'document', id)).map((entry) => entry.action)

    // The posted event still reaches the outbox relay, and a subscriber records the result.
    const doc = await invoice()
    expect(doc.fiscal).toEqual([])
    const delivered: OutboxEvent[] = []
    const relay = createOutboxRelay({
      db: db.executor,
      engine: db.engine,
      clock,
      publish: async (event) => {
        delivered.push(event)
        if (event.type !== 'document.posted') return
        const payload = event.payload as { documentId: string }
        await erp.documents.recordFiscalResult(ctx, {
          documentId: payload.documentId,
          authority: 'tax_office',
          status: 'pending',
          deviceId: 'device-1',
        })
      },
    })
    expect((await relay.runOnce()).published).toBeGreaterThan(0)
    expect(delivered.map((event) => event.type)).toContain('document.posted')
    const pending = await erp.documents.get(ctx, doc.id)
    expect(pending.fiscal).toMatchObject([
      { authority: 'tax_office', status: 'pending', deviceId: 'device-1', signedAt: null },
    ])

    // Pending to failed, failed back to pending for a retry, then signed.
    const failed = await erp.documents.recordFiscalResult(ctx, {
      documentId: doc.id,
      authority: 'tax_office',
      status: 'failed',
      errorCode: 'TIMEOUT',
      errorMessage: 'No answer in time',
    })
    expect(failed.fiscal[0]).toMatchObject({
      status: 'failed',
      errorCode: 'TIMEOUT',
      errorMessage: 'No answer in time',
      deviceId: null,
    })
    await erp.documents.recordFiscalResult(ctx, {
      documentId: doc.id,
      authority: 'tax_office',
      status: 'pending',
    })
    const retried = await erp.documents.get(ctx, doc.id)
    expect(retried.fiscal[0]).toMatchObject({ status: 'pending', errorCode: null })

    // A failed record cannot jump to signed: it goes back to pending first.
    await erp.documents.recordFiscalResult(ctx, {
      documentId: doc.id,
      authority: 'tax_office',
      status: 'failed',
      errorCode: 'REJECTED',
    })
    await expect(
      erp.documents.recordFiscalResult(ctx, {
        documentId: doc.id,
        authority: 'tax_office',
        status: 'signed',
        fiscalNumber: 'FN-1',
      }),
    ).rejects.toMatchObject({ code: 'FISCAL_TRANSITION_INVALID' })
    await erp.documents.recordFiscalResult(ctx, {
      documentId: doc.id,
      authority: 'tax_office',
      status: 'pending',
    })

    const signedInput = {
      documentId: doc.id,
      authority: 'tax_office',
      status: 'signed',
      fiscalNumber: 'FN-1001',
      verificationCode: 'VC-77',
      qrPayload: 'qr:FN-1001',
      deviceId: 'device-1',
      signedAt: '2026-05-04T09:00:05.000Z',
    } as const
    const signed = await erp.documents.recordFiscalResult(ctx, signedInput)
    expect(signed.fiscal).toEqual([
      {
        authority: 'tax_office',
        status: 'signed',
        fiscalNumber: 'FN-1001',
        verificationCode: 'VC-77',
        qrPayload: 'qr:FN-1001',
        deviceId: 'device-1',
        signedAt: '2026-05-04T09:00:05.000Z',
        errorCode: null,
        errorMessage: null,
        updatedAt: '2026-05-04T09:00:00.000Z',
      },
    ])

    // Signed is final; the same answer again is a replay that writes nothing.
    const before = await timeline(doc.id)
    const replay = await erp.documents.recordFiscalResult(ctx, signedInput)
    expect(replay.fiscal).toEqual(signed.fiscal)
    expect(await timeline(doc.id)).toEqual(before)
    for (const change of [
      { status: 'pending' },
      { status: 'failed', errorCode: 'LATE' },
      { status: 'signed', fiscalNumber: 'FN-2002' },
    ] as const) {
      await expect(
        erp.documents.recordFiscalResult(ctx, {
          documentId: doc.id,
          authority: 'tax_office',
          ...change,
        }),
      ).rejects.toMatchObject({ code: 'FISCAL_TRANSITION_INVALID' })
    }
    expect((await erp.documents.get(ctx, doc.id)).fiscal).toEqual(signed.fiscal)

    // A signed time left out is the time of recording, and a replay of that is also a no-op.
    const second = await invoice()
    const stamped = await erp.documents.recordFiscalResult(ctx, {
      documentId: second.id,
      authority: 'tax_office',
      status: 'signed',
      fiscalNumber: 'FN-1002',
    })
    expect(stamped.fiscal[0]?.signedAt).toBe('2026-05-04T09:00:00.000Z')
    clock.advance(60_000)
    const stampedAgain = await erp.documents.recordFiscalResult(ctx, {
      documentId: second.id,
      authority: 'tax_office',
      status: 'signed',
      fiscalNumber: 'FN-1002',
    })
    expect(stampedAgain.fiscal).toEqual(stamped.fiscal)

    // Authorities are separate records on one document, listed by name.
    await erp.documents.recordFiscalResult(ctx, {
      documentId: doc.id,
      authority: 'another_office',
      status: 'pending',
    })
    expect((await erp.documents.get(ctx, doc.id)).fiscal.map((f) => f.authority)).toEqual([
      'another_office',
      'tax_office',
    ])
    expect((await erp.documents.list(ctx)).find((d) => d.id === doc.id)?.fiscal).toHaveLength(2)

    // A signed document cannot be voided, and nothing is reversed.
    const refused = await erp.documents
      .void(ctx, doc.id, 'mistake')
      .then(() => undefined)
      .catch((error: unknown) => error)
    expect(refused).toMatchObject({
      code: 'DOCUMENT_FISCALISED',
      details: { authorities: ['tax_office'] },
    })
    expect((refused as { fix: string }).fix).toContain('credit note')
    const stillPosted = await erp.documents.get(ctx, doc.id)
    expect(stillPosted.status).toBe('posted')
    expect(stillPosted.voidReason).toBeNull()

    // Pending or failed records do not block a void.
    const third = await invoice()
    await erp.documents.recordFiscalResult(ctx, {
      documentId: third.id,
      authority: 'tax_office',
      status: 'failed',
      errorCode: 'DOWN',
    })
    expect((await erp.documents.void(ctx, third.id, 'wrong customer')).status).toBe('void')

    // Only a posted document takes a result.
    await expect(
      erp.documents.recordFiscalResult(ctx, {
        documentId: third.id,
        authority: 'tax_office',
        status: 'pending',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    const draft = await erp.documents.createDraft(ctx, 'invoice', {
      partyId: customer.id,
      currency: 'UGX',
      occurredOn: '2026-05-04',
      idempotencyKey: 'fiscal-draft',
      lines: [{ description: 'Fees', quantity: '1', unitPrice: ugx(1_000n) }],
    })
    await expect(
      erp.documents.recordFiscalResult(ctx, {
        documentId: draft.id,
        authority: 'tax_office',
        status: 'pending',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    // Each status asks for its own fields.
    const bad = (extra: Record<string, string>) =>
      erp.documents.recordFiscalResult(ctx, {
        documentId: second.id,
        authority: 'third_office',
        ...extra,
      } as never)
    await expect(bad({ status: 'signed' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(bad({ status: 'failed' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      bad({ status: 'signed', fiscalNumber: 'x', errorCode: 'E' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(bad({ status: 'pending', fiscalNumber: 'x' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(
      bad({ status: 'signed', fiscalNumber: 'x', signedAt: 'yesterday' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Its own permission, and every change is audited.
    const reader = documentsCtx('u_reader', DOCUMENTS_PERMISSIONS, 't_fiscal')
    await expect(
      erp.documents.recordFiscalResult(reader, {
        documentId: second.id,
        authority: 'tax_office',
        status: 'pending',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const actions = await timeline(doc.id)
    expect(actions.filter((action) => action === 'document.fiscal_recorded')).toHaveLength(7)
    expect(erp.permissions).toContain('documents.fiscal')
  } finally {
    await db.close()
  }
}

describe('fiscal results on documents', () => {
  it('records, guards transitions and blocks voiding a signed document on SQLite', async () => {
    await exercise(openSqlite())
  })

  it.skipIf(engineUrls.postgres === undefined)(
    'does the same on PostgreSQL',
    async () => {
      if (engineUrls.postgres !== undefined) await exercise(await openPostgres(engineUrls.postgres))
    },
    60_000,
  )

  it.skipIf(engineUrls.mysql === undefined)(
    'does the same on MySQL',
    async () => {
      if (engineUrls.mysql !== undefined) await exercise(await openMysql(engineUrls.mysql))
    },
    60_000,
  )
})
