import { createHash } from 'node:crypto'
import {
  assertIsoDate as assertDate,
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  Money,
  newId,
  type SqlExecutor,
} from '@pimacore/core'
import type { DocumentService } from '@pimacore/documents'
import type { LedgerService } from '@pimacore/ledger'
import {
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  tableMigrations,
  toBigIntValue,
} from '@pimacore/storage'
import { paymentsTables } from './schema'

export type PaymentDirection = 'in' | 'out'
export type PaymentMethod = 'cash' | 'bank' | 'mobile_money' | 'card' | 'other'

export interface PaymentInput {
  readonly partyId: string
  readonly direction: PaymentDirection
  readonly amount: Money
  readonly occurredOn?: string
  readonly method?: PaymentMethod
  readonly reference?: string
  readonly idempotencyKey: string
  /** Overrides the configured settlement (bank/cash) account for this payment. */
  readonly accountId?: string
  /** Overrides the configured suspense (clearing) account for this payment. */
  readonly suspenseAccountId?: string
}

export interface AllocationInput {
  readonly documentId: string
  readonly amount: Money
}

export interface Payment {
  readonly id: string
  readonly tenantId: string
  readonly partyId: string
  readonly direction: PaymentDirection
  readonly amount: Money
  readonly allocated: Money
  readonly unallocated: Money
  readonly occurredOn: string
  readonly journalId: string
  readonly status: 'recorded' | 'partially_allocated' | 'allocated'
}

export interface PaymentService {
  record(ctx: Ctx, input: PaymentInput): Promise<Payment>
  /** Partial and over-payments are first-class; the remainder stays unallocated. */
  allocate(ctx: Ctx, paymentId: string, allocations: readonly AllocationInput[]): Promise<Payment>
  unallocate(ctx: Ctx, paymentId: string, documentId: string): Promise<Payment>
  get(ctx: Ctx, paymentId: string): Promise<Payment>
}

export interface PaymentRow {
  tenant_id: string
  id: string
  party_id: string
  direction: string
  method: string | null
  reference: string | null
  amount_minor: bigint
  currency: string
  allocated_minor: bigint
  occurred_on: string
  journal_id: string
  account_id: string
  suspense_account_id: string
  idempotency_key: string
  request_hash: string
  status: string
  created_at: string
}

export interface PaymentAllocationRow {
  tenant_id: string
  id: string
  payment_id: string
  document_id: string
  amount_minor: bigint
  currency: string
  journal_id: string
  created_at: string
}

export interface PaymentsDatabase {
  payment: PaymentRow
  payment_allocation: PaymentAllocationRow
}

export interface PaymentAccountsConfig {
  readonly cashAccountId?: string
  readonly bankAccountId?: string
  readonly suspenseAccountId?: string
}

export interface PaymentsModuleOptions {
  /**
   * Fallback settlement accounts when a payment does not name them. Settings
   * keys `payments.cash_account_id`, `payments.bank_account_id` and
   * `payments.suspense_account_id` take precedence over these.
   */
  readonly accounts?: PaymentAccountsConfig
}

const DIRECTIONS: readonly PaymentDirection[] = ['in', 'out']
const METHODS: readonly PaymentMethod[] = ['cash', 'bank', 'mobile_money', 'card', 'other']

interface SettingsReader {
  get(ctx: Ctx, key: string): Promise<unknown>
}

interface PartyReader {
  get(ctx: Ctx, partyId: string): Promise<unknown>
}

function statusOf(amount: bigint, allocated: bigint): Payment['status'] {
  if (allocated === 0n) return 'recorded'
  if (allocated >= amount) return 'allocated'
  return 'partially_allocated'
}

export function createPaymentsService(
  runtime: ModuleRuntime,
  options: PaymentsModuleOptions = {},
): PaymentService {
  const engine = engineForKind(runtime.dialect)
  const configured = options.accounts ?? {}

  const ledger = (): LedgerService => runtime.services.ledger as LedgerService
  const documentsSvc = (): DocumentService => runtime.services.documents as DocumentService

  const dbOf = async (
    ctx: Ctx,
  ): Promise<{ db: Kysely<PaymentsDatabase>; tenantId: string; executor: SqlExecutor }> => {
    const scoped = await runtime.resolveDb(ctx)
    return {
      db: kyselyFor<PaymentsDatabase>(scoped, engine),
      tenantId: scoped.tenantId,
      executor: scoped.executor,
    }
  }

  async function settingId(ctx: Ctx, key: string): Promise<string | null> {
    const settings = runtime.services.settings as SettingsReader | undefined
    if (settings === undefined || typeof settings.get !== 'function') return null
    const value = await settings.get(ctx, key)
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    return null
  }

  interface ResolvedAccounts {
    readonly accountId: string
    readonly suspenseAccountId: string
  }

  async function resolveAccounts(ctx: Ctx, input: PaymentInput): Promise<ResolvedAccounts> {
    const method = input.method ?? 'bank'
    const fromSettings =
      method === 'cash'
        ? await settingId(ctx, 'payments.cash_account_id')
        : await settingId(ctx, 'payments.bank_account_id')
    const accountId =
      input.accountId ??
      fromSettings ??
      (await settingId(ctx, 'payments.account_id')) ??
      (method === 'cash' ? configured.cashAccountId : configured.bankAccountId) ??
      configured.bankAccountId ??
      configured.cashAccountId
    const suspenseAccountId =
      input.suspenseAccountId ??
      (await settingId(ctx, 'payments.suspense_account_id')) ??
      configured.suspenseAccountId
    if (accountId === undefined || suspenseAccountId === undefined) {
      throw invalidInput(
        'A payment needs a settlement account and a suspense account.',
        undefined,
        'Set payments.bank_account_id / payments.cash_account_id and payments.suspense_account_id in settings, pass accountId/suspenseAccountId on the payment, or configure payments({ accounts }).',
      )
    }
    return { accountId, suspenseAccountId }
  }

  function rowToPayment(row: PaymentRow): Payment {
    const amount = Money.of(toBigIntValue(row.amount_minor), row.currency)
    const allocated = Money.of(toBigIntValue(row.allocated_minor), row.currency)
    return {
      id: row.id,
      tenantId: row.tenant_id,
      partyId: row.party_id,
      direction: row.direction as PaymentDirection,
      amount,
      allocated,
      unallocated: amount.minus(allocated),
      occurredOn: row.occurred_on,
      journalId: row.journal_id,
      status: row.status as Payment['status'],
    }
  }

  /**
   * Load a payment. `forUpdate` row-locks it first: allocate/unallocate do a
   * read-check-write of `allocated_minor`, and concurrent callers must
   * serialise or the over-allocation check is bypassed and an update is lost.
   */
  async function loadPayment(
    db: Kysely<PaymentsDatabase>,
    tenantId: string,
    paymentId: string,
    forUpdate = false,
  ): Promise<PaymentRow> {
    const query = scopedTable(db, tenantId, 'payment').select().where('id', '=', paymentId)
    const row = await (forUpdate ? exclusiveLock(query, engine) : query).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Payment ${paymentId} does not exist for this tenant.`,
        fix: 'Record the payment first, or correct the payment id.',
        details: { paymentId },
      })
    }
    return row
  }

  function requestHash(input: {
    partyId: string
    direction: string
    amount: Money
    occurredOn: string
    method: string | null
    reference: string | null
    accountId: string
    suspenseAccountId: string
  }): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          partyId: input.partyId,
          direction: input.direction,
          amount: input.amount.amount.toString(),
          currency: input.amount.currency,
          occurredOn: input.occurredOn,
          method: input.method,
          reference: input.reference,
          accountId: input.accountId,
          suspenseAccountId: input.suspenseAccountId,
        }),
        'utf8',
      )
      .digest('hex')
  }

  return {
    async record(ctx: Ctx, input: PaymentInput): Promise<Payment> {
      assertPermission(ctx, 'payments.write')
      if (!DIRECTIONS.includes(input.direction)) {
        throw invalidInput(`Payment direction must be in or out, received ${input.direction}.`)
      }
      if (input.method !== undefined && !METHODS.includes(input.method)) {
        throw invalidInput(`Payment method must be one of ${METHODS.join(', ')}.`, {
          method: input.method,
        })
      }
      if (input.idempotencyKey.trim().length === 0) {
        throw invalidInput('record needs a non-empty idempotencyKey.')
      }
      if (input.amount.isNegative() || input.amount.isZero()) {
        throw invalidInput('A payment amount must be positive.')
      }
      const occurredOn = input.occurredOn ?? runtime.clock.now().toISOString().slice(0, 10)
      assertDate(occurredOn, 'occurredOn')

      const parties = runtime.services.parties as PartyReader | undefined
      if (parties !== undefined && typeof parties.get === 'function') {
        await parties.get(ctx, input.partyId)
      }

      const accounts = await resolveAccounts(ctx, input)
      const hash = requestHash({
        partyId: input.partyId,
        direction: input.direction,
        amount: input.amount,
        occurredOn,
        method: input.method ?? null,
        reference: input.reference ?? null,
        accountId: accounts.accountId,
        suspenseAccountId: accounts.suspenseAccountId,
      })

      const { db, tenantId, executor } = await dbOf(ctx)
      const prior = await scopedTable(db, tenantId, 'payment')
        .select()
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirst()
      if (prior !== undefined) {
        if (prior.request_hash !== hash) {
          throw new ErpError({
            code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
            message: `Idempotency key ${input.idempotencyKey} was already used with a different payload.`,
            fix: 'Reuse the original payload with this key, or choose a new key.',
            details: { key: input.idempotencyKey },
          })
        }
        return rowToPayment(prior)
      }

      const paymentId = newId(runtime.clock.now().getTime())
      const amount = input.amount
      const lines =
        input.direction === 'in'
          ? [
              { accountId: accounts.accountId, amount },
              { accountId: accounts.suspenseAccountId, amount: amount.negate() },
            ]
          : [
              { accountId: accounts.suspenseAccountId, amount },
              { accountId: accounts.accountId, amount: amount.negate() },
            ]
      const posted = await ledger().post(ctx, {
        occurredOn,
        currency: amount.currency,
        lines,
        series: 'PAY',
        source: { type: 'payment', id: paymentId },
        idempotencyKey: `payment:${input.idempotencyKey}:record`,
        memo: `${input.direction === 'in' ? 'Receipt' : 'Payment'} ${input.method ?? 'bank'}`,
      })

      const row: PaymentRow = {
        tenant_id: tenantId,
        id: paymentId,
        party_id: input.partyId,
        direction: input.direction,
        method: input.method ?? null,
        reference: input.reference?.trim() ? input.reference.trim() : null,
        amount_minor: amount.amount,
        currency: amount.currency,
        allocated_minor: 0n,
        occurred_on: occurredOn,
        journal_id: posted.journal.id,
        account_id: accounts.accountId,
        suspense_account_id: accounts.suspenseAccountId,
        idempotency_key: input.idempotencyKey,
        request_hash: hash,
        status: 'recorded',
        created_at: runtime.clock.now().toISOString(),
      }
      const recorded = await insertToleratingUnique(executor, runtime.dialect, async () => {
        await scopedTable(db, tenantId, 'payment').insert(row)
      })
      if (!recorded) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `A concurrent payment used idempotency key ${input.idempotencyKey}.`,
          fix: 'Retry the whole transaction; the retry replays the original payment.',
          retryable: true,
          details: { key: input.idempotencyKey },
        })
      }
      await runtime.audit(ctx, {
        action: 'payment.recorded',
        entityType: 'payment',
        entityId: paymentId,
        changes: {
          party_id: { from: null, to: input.partyId },
          direction: { from: null, to: input.direction },
          amount_minor: { from: null, to: amount.amount.toString() },
          currency: { from: null, to: amount.currency },
          journal_id: { from: null, to: posted.journal.id },
          account_id: { from: null, to: accounts.accountId },
          suspense_account_id: { from: null, to: accounts.suspenseAccountId },
        },
      })
      await runtime.outbox(ctx, {
        type: 'payment.recorded',
        payload: {
          paymentId,
          partyId: input.partyId,
          direction: input.direction,
          amount: amount.amount.toString(),
          currency: amount.currency,
          journalId: posted.journal.id,
        },
        aggregateType: 'payment',
        aggregateId: paymentId,
      })
      return rowToPayment(row)
    },

    async allocate(
      ctx: Ctx,
      paymentId: string,
      allocations: readonly AllocationInput[],
    ): Promise<Payment> {
      assertPermission(ctx, 'payments.allocate')
      if (allocations.length === 0) {
        throw invalidInput('allocate needs at least one allocation.')
      }
      const { db, tenantId } = await dbOf(ctx)
      const payment = await loadPayment(db, tenantId, paymentId, true)
      const currency = payment.currency
      const amountTotal = toBigIntValue(payment.amount_minor)
      const allocatedTotal = toBigIntValue(payment.allocated_minor)

      const aggregated = new Map<string, bigint>()
      for (const allocation of allocations) {
        if (allocation.amount.isNegative() || allocation.amount.isZero()) {
          throw invalidInput('An allocation amount must be positive.', {
            documentId: allocation.documentId,
          })
        }
        if (allocation.amount.currency !== currency) {
          throw invalidInput(
            `Allocation for document ${allocation.documentId} is ${allocation.amount.currency}, the payment is ${currency}.`,
            { documentId: allocation.documentId },
          )
        }
        aggregated.set(
          allocation.documentId,
          (aggregated.get(allocation.documentId) ?? 0n) + allocation.amount.amount,
        )
      }
      const batchTotal = [...aggregated.values()].reduce((sum, v) => sum + v, 0n)
      if (allocatedTotal + batchTotal > amountTotal) {
        throw invalidInput(
          `Allocating ${batchTotal} minor units exceeds the unallocated remainder of payment ${paymentId}.`,
          {
            paymentId,
            unallocated: (amountTotal - allocatedTotal).toString(),
          },
        )
      }

      // Validate every target before posting anything.
      const plans: {
        documentId: string
        amountMinor: bigint
        settlementAccountId: string
      }[] = []
      for (const [documentId, amountMinor] of aggregated) {
        const doc = await documentsSvc().get(ctx, documentId)
        if (doc.partyId !== payment.party_id) {
          throw invalidInput(
            `Document ${documentId} belongs to party ${doc.partyId}, not this payment's party ${payment.party_id}.`,
            { documentId, paymentId },
          )
        }
        if (doc.currency !== currency) {
          throw invalidInput(
            `Document ${documentId} is ${doc.currency}, the payment is ${currency}.`,
            { documentId },
          )
        }
        if (doc.status !== 'posted' && doc.status !== 'partially_paid' && doc.status !== 'paid') {
          throw new ErpError({
            code: knownErrorCodes.CONFLICT,
            message: `Document ${documentId} is ${doc.status}; only posted documents accept allocations.`,
            fix: 'Post the document before allocating this payment against it.',
            details: { documentId, status: doc.status },
          })
        }
        plans.push({
          documentId,
          amountMinor,
          settlementAccountId: await documentsSvc().allocationAccount(ctx, documentId),
        })
      }

      for (const plan of plans) {
        const allocationId = newId(runtime.clock.now().getTime())
        const amount = Money.of(plan.amountMinor, currency)
        const lines =
          payment.direction === 'in'
            ? [
                { accountId: payment.suspense_account_id, amount },
                { accountId: plan.settlementAccountId, amount: amount.negate() },
              ]
            : [
                { accountId: plan.settlementAccountId, amount },
                { accountId: payment.suspense_account_id, amount: amount.negate() },
              ]
        const posted = await ledger().post(ctx, {
          occurredOn: payment.occurred_on,
          currency,
          lines,
          series: 'PAY',
          source: { type: 'payment', id: paymentId },
          idempotencyKey: `payment-alloc:${allocationId}`,
          memo: `Allocation of payment ${paymentId}`,
        })
        await scopedTable(db, tenantId, 'payment_allocation').insert({
          id: allocationId,
          payment_id: paymentId,
          document_id: plan.documentId,
          amount_minor: plan.amountMinor,
          currency,
          journal_id: posted.journal.id,
          created_at: runtime.clock.now().toISOString(),
        })
        await documentsSvc().applyAllocation(ctx, plan.documentId, amount)
      }

      const nextAllocated = allocatedTotal + batchTotal
      const nextStatus = statusOf(amountTotal, nextAllocated)
      await scopedTable(db, tenantId, 'payment')
        .update()
        .set({ allocated_minor: nextAllocated, status: nextStatus })
        .where('id', '=', paymentId)
        .execute()
      await runtime.audit(ctx, {
        action: 'payment.allocated',
        entityType: 'payment',
        entityId: paymentId,
        changes: {
          allocated_minor: { from: allocatedTotal.toString(), to: nextAllocated.toString() },
          status: { from: payment.status, to: nextStatus },
          documents: {
            from: null,
            to: plans.map((p) => p.documentId).join(','),
          },
        },
      })
      await runtime.outbox(ctx, {
        type: 'payment.allocated',
        payload: {
          paymentId,
          allocations: plans.map((p) => ({
            documentId: p.documentId,
            amount: p.amountMinor.toString(),
          })),
          currency,
        },
        aggregateType: 'payment',
        aggregateId: paymentId,
      })
      return rowToPayment({
        ...payment,
        allocated_minor: nextAllocated,
        status: nextStatus,
      })
    },

    async unallocate(ctx: Ctx, paymentId: string, documentId: string): Promise<Payment> {
      assertPermission(ctx, 'payments.allocate')
      const { db, tenantId } = await dbOf(ctx)
      const payment = await loadPayment(db, tenantId, paymentId, true)
      const rows = await scopedTable(db, tenantId, 'payment_allocation')
        .select()
        .where('payment_id', '=', paymentId)
        .where('document_id', '=', documentId)
        .execute()
      if (rows.length === 0) {
        throw new ErpError({
          code: knownErrorCodes.NOT_FOUND,
          message: `Payment ${paymentId} has no allocation against document ${documentId}.`,
          fix: 'Allocate first, or correct the payment/document ids.',
          details: { paymentId, documentId },
        })
      }
      let released = 0n
      for (const row of rows) {
        await ledger().reverse(ctx, row.journal_id, {
          idempotencyKey: `payment-alloc-reverse:${row.id}`,
        })
        released += toBigIntValue(row.amount_minor)
      }
      await scopedTable(db, tenantId, 'payment_allocation')
        .deleteFrom()
        .where('payment_id', '=', paymentId)
        .where('document_id', '=', documentId)
        .execute()
      await documentsSvc().applyAllocation(
        ctx,
        documentId,
        Money.of(released, payment.currency).negate(),
      )
      const amountTotal = toBigIntValue(payment.amount_minor)
      const nextAllocated = toBigIntValue(payment.allocated_minor) - released
      const nextStatus = statusOf(amountTotal, nextAllocated)
      await scopedTable(db, tenantId, 'payment')
        .update()
        .set({ allocated_minor: nextAllocated, status: nextStatus })
        .where('id', '=', paymentId)
        .execute()
      await runtime.audit(ctx, {
        action: 'payment.unallocated',
        entityType: 'payment',
        entityId: paymentId,
        changes: {
          allocated_minor: {
            from: payment.allocated_minor.toString(),
            to: nextAllocated.toString(),
          },
          status: { from: payment.status, to: nextStatus },
          document_id: { from: documentId, to: null },
          released_minor: { from: null, to: released.toString() },
        },
      })
      await runtime.outbox(ctx, {
        type: 'payment.unallocated',
        payload: {
          paymentId,
          documentId,
          released: released.toString(),
          currency: payment.currency,
        },
        aggregateType: 'payment',
        aggregateId: paymentId,
      })
      return rowToPayment({
        ...payment,
        allocated_minor: nextAllocated,
        status: nextStatus,
      })
    },

    async get(ctx: Ctx, paymentId: string): Promise<Payment> {
      assertPermission(ctx, 'payments.read')
      const { db, tenantId } = await dbOf(ctx)
      return rowToPayment(await loadPayment(db, tenantId, paymentId))
    },
  }
}

export function payments(options: PaymentsModuleOptions = {}): ModuleManifest<{
  payments: (runtime: ModuleRuntime) => PaymentService
}> {
  return defineModule({
    id: 'payments',
    version: '0.1.0',
    dependsOn: ['documents', 'ledger'],
    tables: paymentsTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: paymentsTables.flatMap((def) => tableMigrations(def)),
    services: {
      payments: (runtime: ModuleRuntime) => createPaymentsService(runtime, options),
    },
    emits: ['payment.recorded', 'payment.allocated', 'payment.unallocated'],
    listensTo: [],
    permissions: ['payments.read', 'payments.write', 'payments.allocate'],
  })
}
