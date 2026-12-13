import {
  type Ctx,
  ErpError,
  knownErrorCodes,
  type ModuleRuntime,
  Money,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  toBigIntValue,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import type {
  ListPaymentsFilter,
  Payment,
  PaymentAllocation,
  PaymentDirection,
  PaymentMethod,
  PaymentStatus,
} from './types'

/** Typed access to the payment tables for one tenant. Not part of the public API. */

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

const iso = (value: string): string => toNullableIso(value) ?? value

export function rowToPayment(row: PaymentRow): Payment {
  const amount = Money.of(toBigIntValue(row.amount_minor), row.currency)
  const allocated = Money.of(toBigIntValue(row.allocated_minor), row.currency)
  return {
    id: row.id,
    tenantId: row.tenant_id,
    partyId: row.party_id,
    direction: row.direction as PaymentDirection,
    method: (toNullableString(row.method) ?? 'bank') as PaymentMethod,
    reference: toNullableString(row.reference),
    amount,
    allocated,
    unallocated: amount.minus(allocated),
    occurredOn: row.occurred_on,
    journalId: row.journal_id,
    accountId: row.account_id,
    suspenseAccountId: row.suspense_account_id,
    status: row.status as PaymentStatus,
    createdAt: iso(row.created_at),
  }
}

export function rowToAllocation(row: PaymentAllocationRow): PaymentAllocation {
  return {
    id: row.id,
    paymentId: row.payment_id,
    documentId: row.document_id,
    amount: Money.of(toBigIntValue(row.amount_minor), row.currency),
    journalId: row.journal_id,
    createdAt: iso(row.created_at),
  }
}

export class PaymentsStore {
  constructor(
    readonly db: Kysely<PaymentsDatabase>,
    readonly tenantId: string,
    readonly executor: SqlExecutor,
    readonly runtime: ModuleRuntime,
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<PaymentsStore> {
    const scoped = await runtime.resolveDb(ctx)
    return new PaymentsStore(
      kyselyFor<PaymentsDatabase>(scoped, engineForKind(runtime.dialect)),
      scoped.tenantId,
      scoped.executor,
      runtime,
    )
  }

  table<T extends keyof PaymentsDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  /**
   * Load a payment. `lock` row-locks it: allocate and unallocate read, check
   * and write `allocated_minor`, and concurrent callers must serialise or
   * the over-allocation check is bypassed and an update is lost.
   */
  async payment(paymentId: string, lock = false): Promise<PaymentRow> {
    const query = this.table('payment').select().where('id', '=', paymentId)
    const row = await (lock
      ? exclusiveLock(query, engineForKind(this.runtime.dialect))
      : query
    ).executeTakeFirst()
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

  async byIdempotencyKey(key: string): Promise<PaymentRow | undefined> {
    return this.table('payment').select().where('idempotency_key', '=', key).executeTakeFirst()
  }

  /** Insert a payment; false when a concurrent writer took the idempotency key. */
  async insertPayment(row: PaymentRow): Promise<boolean> {
    return insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('payment').insert(row)
    })
  }

  async allocations(paymentId: string, documentId?: string): Promise<PaymentAllocationRow[]> {
    let query = this.table('payment_allocation')
      .select()
      .where('payment_id', '=', paymentId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
    if (documentId !== undefined) query = query.where('document_id', '=', documentId)
    return query.execute()
  }

  async allAllocations(): Promise<PaymentAllocationRow[]> {
    return this.table('payment_allocation').select().execute()
  }

  async allPayments(): Promise<PaymentRow[]> {
    return this.table('payment').select().orderBy('id', 'asc').execute()
  }

  async list(filter: ListPaymentsFilter & { limit: number; offset: number }): Promise<Payment[]> {
    let query = this.table('payment')
      .select()
      .orderBy('occurred_on', 'desc')
      .orderBy('id', 'desc')
      .limit(filter.limit)
      .offset(filter.offset)
    if (filter.partyId !== undefined) query = query.where('party_id', '=', filter.partyId)
    if (filter.status !== undefined) query = query.where('status', '=', filter.status)
    return (await query.execute()).map(rowToPayment)
  }

  async setAllocated(
    row: PaymentRow,
    allocatedMinor: bigint,
    status: PaymentStatus,
  ): Promise<PaymentRow> {
    await this.table('payment')
      .update()
      .set({ allocated_minor: allocatedMinor, status })
      .where('id', '=', row.id)
      .execute()
    return { ...row, allocated_minor: allocatedMinor, status }
  }
}
