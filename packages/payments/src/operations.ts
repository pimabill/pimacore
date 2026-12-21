import {
  type CommandContext,
  type Ctx,
  defineCommand,
  defineQuery,
  ErpError,
  invalidInput,
  isErpError,
  knownErrorCodes,
  Money,
  newId,
  optionalDep,
  type PublicOperations,
  s,
  useDeps,
} from '@pimacore/core'
import { documentsApi } from '@pimacore/documents'
import { ledgerApi } from '@pimacore/ledger'
import { partiesApi } from '@pimacore/parties'
import { settingsApi } from '@pimacore/settings'
import { toBigIntValue, toNullableString } from '@pimacore/storage'
import { allocationLines, paymentLines, requestHash, statusOf } from './domain'
import {
  type PaymentAllocationRow,
  type PaymentRow,
  PaymentsStore,
  rowToAllocation,
  rowToPayment,
} from './store'
import type {
  Payment,
  PaymentAllocation,
  PaymentIssue,
  PaymentMethod,
  PaymentsModuleOptions,
  PaymentsVerifyResult,
} from './types'

export const PAYMENT_DIRECTIONS = ['in', 'out'] as const
export const PAYMENT_METHODS = ['cash', 'bank', 'mobile_money', 'card', 'other'] as const
export const PAYMENT_STATUSES = ['recorded', 'partially_allocated', 'allocated'] as const

export const paymentDeps = {
  ledger: ledgerApi,
  documents: documentsApi,
  parties: partiesApi,
} as const

/** How a recorded payment reads in the ledger: who, how, and the reference when there is one. */
function recordMemo(
  direction: 'in' | 'out',
  party: string,
  method: string,
  reference: string | null,
): string {
  const head = `${direction === 'in' ? 'Receipt from' : 'Payment to'} ${party} by ${method.replace('_', ' ')}`
  return (reference === null ? head : `${head} · ${reference}`).slice(0, 500)
}

/** How an allocation reads in the ledger: the payment, by its reference when there is one, and the document. */
function allocationMemo(direction: string, reference: string | null, document: string): string {
  const kind = direction === 'in' ? 'Receipt' : 'Payment'
  return `${reference === null ? kind : `${kind} ${reference}`} allocated to ${document}`.slice(
    0,
    500,
  )
}

async function settingId(ctx: Ctx, cx: CommandContext, key: string): Promise<string | null> {
  const settings = optionalDep(cx.runtime, settingsApi)
  if (settings === undefined) return null
  const value = await settings.get(ctx, key)
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

async function resolveAccounts(
  cx: CommandContext,
  options: PaymentsModuleOptions,
  input: { method: PaymentMethod; accountId?: string; suspenseAccountId?: string },
): Promise<{ accountId: string; suspenseAccountId: string }> {
  const configured = options.accounts ?? {}
  const cash = input.method === 'cash'
  const accountId =
    input.accountId ??
    (await settingId(cx.ctx, cx, cash ? 'payments.cash_account_id' : 'payments.bank_account_id')) ??
    (await settingId(cx.ctx, cx, 'payments.account_id')) ??
    (cash ? configured.cashAccountId : configured.bankAccountId) ??
    configured.bankAccountId ??
    configured.cashAccountId
  const suspenseAccountId =
    input.suspenseAccountId ??
    (await settingId(cx.ctx, cx, 'payments.suspense_account_id')) ??
    configured.suspenseAccountId
  if (accountId === undefined || suspenseAccountId === undefined) {
    throw invalidInput(
      'A payment needs a settlement account and a suspense account.',
      undefined,
      'Set payments.bank_account_id (or payments.cash_account_id) and payments.suspense_account_id in settings, pass accountId and suspenseAccountId on the payment, or configure payments({ accounts }).',
    )
  }
  return { accountId, suspenseAccountId }
}

/**
 * The payments operations. They are built per `payments(options)` call
 * because recording a payment falls back to the module's configured
 * accounts.
 */
export function paymentOperations(options: PaymentsModuleOptions = {}) {
  const recordPayment = defineCommand({
    name: 'payments.payment.record',
    permission: 'payments.write',
    description:
      'Record money received (in) or paid (out). It posts to the settlement account against suspense until allocated to documents. Idempotent on idempotencyKey.',
    input: s.object({
      partyId: s.id(),
      direction: s.enum(PAYMENT_DIRECTIONS),
      amount: s.money({ positive: true }),
      occurredOn: s.date().optional(),
      method: s.enum(PAYMENT_METHODS).optional(),
      reference: s.string({ max: 255 }).optional(),
      idempotencyKey: s.string({ min: 1, max: 191 }),
      accountId: s.id().optional(),
      suspenseAccountId: s.id().optional(),
    }),
    async handler(cx, input): Promise<Payment> {
      const { ledger, parties } = useDeps(cx.runtime, paymentDeps)
      const now = cx.runtime.clock.now()
      const occurredOn = input.occurredOn ?? now.toISOString().slice(0, 10)
      const method = input.method ?? 'bank'
      const reference =
        input.reference !== undefined && input.reference.length > 0 ? input.reference : null
      const party = await parties.get(cx.ctx, input.partyId)
      const accounts = await resolveAccounts(cx, options, {
        method,
        ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
        ...(input.suspenseAccountId === undefined
          ? {}
          : { suspenseAccountId: input.suspenseAccountId }),
      })
      const hash = requestHash({
        partyId: input.partyId,
        direction: input.direction,
        amount: input.amount.amount.toString(),
        currency: input.amount.currency,
        occurredOn,
        method,
        reference,
        accountId: accounts.accountId,
        suspenseAccountId: accounts.suspenseAccountId,
      })
      const store = await PaymentsStore.open(cx.runtime, cx.ctx)
      const prior = await store.byIdempotencyKey(input.idempotencyKey)
      if (prior !== undefined) {
        if (prior.request_hash !== hash) {
          throw new ErpError({
            code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
            message: `Idempotency key ${input.idempotencyKey} was already used with a different payload.`,
            fix: 'Reuse the original payload with this key, or choose a new key.',
            details: { key: input.idempotencyKey },
          })
        }
        cx.unchanged('idempotent replay')
        return rowToPayment(prior)
      }

      const paymentId = newId(now.getTime())
      const journalKey = `payment:${input.idempotencyKey}:record`
      const posted = await ledger
        .post(cx.ctx, {
          occurredOn,
          currency: input.amount.currency,
          lines: paymentLines(input.direction, input.amount, accounts),
          series: 'PAY',
          source: { type: 'payment', id: paymentId },
          idempotencyKey: journalKey,
          memo: recordMemo(input.direction, party.displayName, method, reference),
        })
        .catch((error: unknown) => {
          // No payment holds this key yet, so a journal already under it was
          // posted by a concurrent attempt with its own payment id: retry the
          // transaction, which then finds that payment and replays it.
          if (isErpError(error) && error.code === knownErrorCodes.IDEMPOTENCY_CONFLICT) {
            throw new ErpError({
              code: knownErrorCodes.RETRYABLE_CONFLICT,
              message: `A concurrent payment used idempotency key ${input.idempotencyKey}.`,
              fix: 'Retry the whole transaction; the retry replays the original payment.',
              retryable: true,
              details: { key: input.idempotencyKey },
            })
          }
          throw error
        })
      const row: PaymentRow = {
        tenant_id: store.tenantId,
        id: paymentId,
        party_id: input.partyId,
        direction: input.direction,
        method,
        reference,
        amount_minor: input.amount.amount,
        currency: input.amount.currency,
        allocated_minor: 0n,
        occurred_on: occurredOn,
        journal_id: posted.journal.id,
        account_id: accounts.accountId,
        suspense_account_id: accounts.suspenseAccountId,
        idempotency_key: input.idempotencyKey,
        request_hash: hash,
        status: 'recorded',
        created_at: now.toISOString(),
      }
      if (!(await store.insertPayment(row))) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `A concurrent payment used idempotency key ${input.idempotencyKey}.`,
          fix: 'Retry the whole transaction; the retry replays the original payment.',
          retryable: true,
          details: { key: input.idempotencyKey },
        })
      }
      cx.audit({
        action: 'payment.recorded',
        entityType: 'payment',
        entityId: paymentId,
        changes: {
          party_id: { from: null, to: input.partyId },
          direction: { from: null, to: input.direction },
          method: { from: null, to: method },
          amount_minor: { from: null, to: input.amount.amount.toString() },
          currency: { from: null, to: input.amount.currency },
          journal_id: { from: null, to: posted.journal.id },
          account_id: { from: null, to: accounts.accountId },
          suspense_account_id: { from: null, to: accounts.suspenseAccountId },
        },
      })
      cx.emit({
        type: 'payment.recorded',
        payload: {
          paymentId,
          partyId: input.partyId,
          direction: input.direction,
          amount: input.amount.amount.toString(),
          currency: input.amount.currency,
          journalId: posted.journal.id,
        },
        aggregateType: 'payment',
        aggregateId: paymentId,
      })
      return rowToPayment(row)
    },
  })

  return { recordPayment }
}

export const allocatePayment = defineCommand({
  name: 'payments.payment.allocate',
  permission: 'payments.allocate',
  description:
    'Allocate part or all of a payment to posted documents of the same party. Each allocation moves the amount from suspense to the document’s receivable or payable; the rest stays unallocated.',
  input: s.object({
    paymentId: s.id(),
    allocations: s.array(s.object({ documentId: s.id(), amount: s.money({ positive: true }) }), {
      min: 1,
      max: 500,
    }),
  }),
  async handler(cx, input): Promise<Payment> {
    const { ledger, documents } = useDeps(cx.runtime, paymentDeps)
    const store = await PaymentsStore.open(cx.runtime, cx.ctx)
    // Lock order: period, payment, documents by id, then accounts (in the ledger).
    const seen = await store.payment(input.paymentId)
    await ledger.lockPeriod(cx.ctx, seen.occurred_on)
    const payment = await store.payment(input.paymentId, true)
    const currency = payment.currency
    const amountTotal = toBigIntValue(payment.amount_minor)
    const allocatedTotal = toBigIntValue(payment.allocated_minor)

    const byDocument = new Map<string, bigint>()
    for (const [index, allocation] of input.allocations.entries()) {
      if (allocation.amount.currency !== currency) {
        throw invalidInput(
          `Allocation ${index} is ${allocation.amount.currency}, the payment is ${currency}.`,
          { path: `allocations[${index}].amount` },
        )
      }
      byDocument.set(
        allocation.documentId,
        (byDocument.get(allocation.documentId) ?? 0n) + allocation.amount.amount,
      )
    }
    const batchTotal = [...byDocument.values()].reduce((sum, value) => sum + value, 0n)
    if (allocatedTotal + batchTotal > amountTotal) {
      throw invalidInput(
        `Allocating ${batchTotal} minor units exceeds the ${amountTotal - allocatedTotal} unallocated on payment ${payment.id}.`,
        { paymentId: payment.id, unallocated: (amountTotal - allocatedTotal).toString() },
        'Allocate at most the unallocated remainder.',
      )
    }

    const documentIds = [...byDocument.keys()].sort()
    const settled: {
      documentId: string
      label: string
      amount: Money
      settlementAccountId: string
    }[] = []
    for (const documentId of documentIds) {
      const amount = Money.of(byDocument.get(documentId) ?? 0n, currency)
      const applied = await documents.applyAllocation(cx.ctx, documentId, amount, payment.party_id)
      const { series, number } = applied.document
      settled.push({
        documentId,
        label: number === null ? series : `${series}-${number}`,
        amount,
        settlementAccountId: applied.settlementAccountId,
      })
    }
    const now = cx.runtime.clock.now()
    for (const entry of settled) {
      const allocationId = newId(now.getTime())
      const posted = await ledger.post(cx.ctx, {
        occurredOn: payment.occurred_on,
        currency,
        lines: allocationLines(
          payment.direction,
          entry.amount,
          payment.suspense_account_id,
          entry.settlementAccountId,
        ),
        series: 'PAY',
        source: { type: 'payment', id: payment.id },
        idempotencyKey: `payment-alloc:${allocationId}`,
        memo: allocationMemo(payment.direction, toNullableString(payment.reference), entry.label),
      })
      const row: PaymentAllocationRow = {
        tenant_id: store.tenantId,
        id: allocationId,
        payment_id: payment.id,
        document_id: entry.documentId,
        amount_minor: entry.amount.amount,
        currency,
        journal_id: posted.journal.id,
        created_at: now.toISOString(),
      }
      await store.table('payment_allocation').insert(row)
    }
    const nextAllocated = allocatedTotal + batchTotal
    const next = await store.setAllocated(
      payment,
      nextAllocated,
      statusOf(amountTotal, nextAllocated),
    )
    cx.audit({
      action: 'payment.allocated',
      entityType: 'payment',
      entityId: payment.id,
      changes: {
        allocated_minor: { from: allocatedTotal.toString(), to: nextAllocated.toString() },
        status: { from: payment.status, to: next.status },
        documents: {
          from: null,
          to: settled.map((entry) => `${entry.documentId}:${entry.amount.amount}`).join(','),
        },
      },
    })
    cx.emit({
      type: 'payment.allocated',
      payload: {
        paymentId: payment.id,
        allocations: settled.map((entry) => ({
          documentId: entry.documentId,
          amount: entry.amount.amount.toString(),
        })),
        currency,
      },
      aggregateType: 'payment',
      aggregateId: payment.id,
    })
    return rowToPayment(next)
  },
})

export const unallocatePayment = defineCommand({
  name: 'payments.payment.unallocate',
  permission: 'payments.allocate',
  description:
    'Release every allocation of a payment against one document: the allocation journals are reversed and the document’s paid amount drops back.',
  input: s.object({ paymentId: s.id(), documentId: s.id() }),
  async handler(cx, input): Promise<Payment> {
    const { ledger, documents } = useDeps(cx.runtime, paymentDeps)
    const store = await PaymentsStore.open(cx.runtime, cx.ctx)
    const seen = await store.payment(input.paymentId)
    await ledger.lockPeriod(cx.ctx, seen.occurred_on)
    const payment = await store.payment(input.paymentId, true)
    const rows = await store.allocations(payment.id, input.documentId)
    if (rows.length === 0) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Payment ${payment.id} has no allocation against document ${input.documentId}.`,
        fix: 'Allocate first, or correct the payment or document id.',
        details: { paymentId: payment.id, documentId: input.documentId },
      })
    }
    const released = rows.reduce((sum, row) => sum + toBigIntValue(row.amount_minor), 0n)
    await documents.applyAllocation(cx.ctx, input.documentId, Money.of(-released, payment.currency))
    for (const row of rows) {
      await ledger.reverse(cx.ctx, row.journal_id, {
        idempotencyKey: `payment-alloc-reverse:${row.id}`,
      })
    }
    await store
      .table('payment_allocation')
      .deleteFrom()
      .where('payment_id', '=', payment.id)
      .where('document_id', '=', input.documentId)
      .execute()
    const amountTotal = toBigIntValue(payment.amount_minor)
    const before = toBigIntValue(payment.allocated_minor)
    const nextAllocated = before - released
    const next = await store.setAllocated(
      payment,
      nextAllocated,
      statusOf(amountTotal, nextAllocated),
    )
    cx.audit({
      action: 'payment.unallocated',
      entityType: 'payment',
      entityId: payment.id,
      changes: {
        allocated_minor: { from: before.toString(), to: nextAllocated.toString() },
        status: { from: payment.status, to: next.status },
        document_id: { from: input.documentId, to: null },
        released_minor: { from: null, to: released.toString() },
      },
    })
    cx.emit({
      type: 'payment.unallocated',
      payload: {
        paymentId: payment.id,
        documentId: input.documentId,
        released: released.toString(),
        currency: payment.currency,
      },
      aggregateType: 'payment',
      aggregateId: payment.id,
    })
    return rowToPayment(next)
  },
})

export const getPayment = defineQuery({
  name: 'payments.payment.get',
  permission: 'payments.read',
  description: 'One payment with its allocated and unallocated amounts.',
  input: s.object({ paymentId: s.id() }),
  async handler(cx, input): Promise<Payment> {
    const store = await PaymentsStore.open(cx.runtime, cx.ctx)
    return rowToPayment(await store.payment(input.paymentId))
  },
})

export const listPayments = defineQuery({
  name: 'payments.payment.list',
  permission: 'payments.read',
  description: 'Payments, newest first, optionally filtered by party and status.',
  input: s.object({
    partyId: s.id().optional(),
    status: s.enum(PAYMENT_STATUSES).optional(),
    limit: s.integer({ min: 1, max: 500 }).optional(),
    offset: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<Payment[]> {
    const store = await PaymentsStore.open(cx.runtime, cx.ctx)
    return store.list({ ...input, limit: input.limit ?? 100, offset: input.offset ?? 0 })
  },
})

export const listAllocations = defineQuery({
  name: 'payments.allocation.list',
  permission: 'payments.read',
  description: 'The live allocations of a payment, oldest first.',
  input: s.object({ paymentId: s.id() }),
  async handler(cx, input): Promise<PaymentAllocation[]> {
    const store = await PaymentsStore.open(cx.runtime, cx.ctx)
    await store.payment(input.paymentId)
    return (await store.allocations(input.paymentId)).map(rowToAllocation)
  },
})

export const verifyPayments = defineQuery({
  name: 'payments.verify',
  permission: 'payments.read',
  description:
    'Check every payment: its allocated amount equals the sum of its allocations and its status agrees; and each document’s paid amount equals what payments allocated to it.',
  input: s.object({}),
  async handler(cx): Promise<PaymentsVerifyResult> {
    const { documents } = useDeps(cx.runtime, paymentDeps)
    const store = await PaymentsStore.open(cx.runtime, cx.ctx)
    const payments = await store.allPayments()
    const allocations = await store.allAllocations()
    const byPayment = new Map<string, bigint>()
    const byDocument = new Map<string, bigint>()
    for (const row of allocations) {
      const amount = toBigIntValue(row.amount_minor)
      byPayment.set(row.payment_id, (byPayment.get(row.payment_id) ?? 0n) + amount)
      byDocument.set(row.document_id, (byDocument.get(row.document_id) ?? 0n) + amount)
    }
    const issues: PaymentIssue[] = []
    for (const row of payments) {
      const amount = toBigIntValue(row.amount_minor)
      const allocated = toBigIntValue(row.allocated_minor)
      const sum = byPayment.get(row.id) ?? 0n
      if (sum !== allocated || allocated > amount) {
        issues.push({
          kind: 'allocation_mismatch',
          entityId: row.id,
          message: `Payment records ${allocated} allocated of ${amount}, its allocations sum to ${sum}.`,
        })
      }
      if (row.status !== statusOf(amount, allocated)) {
        issues.push({
          kind: 'status_mismatch',
          entityId: row.id,
          message: `Payment is ${row.status} with ${allocated} of ${amount} allocated.`,
        })
      }
    }
    const documentIds = [...byDocument.keys()].sort()
    const paid = await documents.paidAmounts(cx.ctx, documentIds)
    for (const documentId of documentIds) {
      const expected = byDocument.get(documentId) ?? 0n
      const actual = paid[documentId]
      if (actual !== expected) {
        issues.push({
          kind: 'document_paid_mismatch',
          entityId: documentId,
          message: `Document shows ${actual ?? 'nothing'} paid, payments allocated ${expected}.`,
        })
      }
    }
    return {
      valid: issues.length === 0,
      paymentsChecked: payments.length,
      documentsChecked: documentIds.length,
      issues,
    }
  },
})

export const paymentsQueries = [getPayment, listPayments, listAllocations, verifyPayments]

/** The payments module's public operations by name, with their input and result types, for typed clients. */
export type PaymentsOperations = PublicOperations<
  | ReturnType<typeof paymentOperations>['recordPayment']
  | typeof allocatePayment
  | typeof unallocatePayment
  | (typeof paymentsQueries)[number]
>
