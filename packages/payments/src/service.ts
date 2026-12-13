import { type Ctx, defineModule, type ModuleManifest, type ModuleRuntime } from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import {
  allocatePayment,
  getPayment,
  listAllocations,
  listPayments,
  paymentDeps,
  paymentOperations,
  paymentsQueries,
  unallocatePayment,
  verifyPayments,
} from './operations'
import { paymentsTables } from './schema'
import type {
  AllocationInput,
  ListPaymentsFilter,
  Payment,
  PaymentAllocation,
  PaymentInput,
  PaymentsModuleOptions,
  PaymentsVerifyResult,
} from './types'

/** Money in and out, and its allocation to documents. Every method runs a command or query. */
export interface PaymentService {
  record(ctx: Ctx, input: PaymentInput): Promise<Payment>
  /** Partial and over-payments are first-class; the remainder stays unallocated. */
  allocate(ctx: Ctx, paymentId: string, allocations: readonly AllocationInput[]): Promise<Payment>
  unallocate(ctx: Ctx, paymentId: string, documentId: string): Promise<Payment>
  get(ctx: Ctx, paymentId: string): Promise<Payment>
  list(ctx: Ctx, filter?: ListPaymentsFilter): Promise<Payment[]>
  allocations(ctx: Ctx, paymentId: string): Promise<PaymentAllocation[]>
  verify(ctx: Ctx): Promise<PaymentsVerifyResult>
}

export function payments(options: PaymentsModuleOptions = {}): ModuleManifest<{
  payments: (runtime: ModuleRuntime) => PaymentService
}> {
  const { recordPayment } = paymentOperations(options)
  return defineModule({
    id: 'payments',
    version: '0.1.0',
    deps: paymentDeps,
    tables: paymentsTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: paymentsTables.flatMap((def) => tableMigrations(def)),
    services: {
      payments: (runtime: ModuleRuntime): PaymentService => ({
        record: (ctx, input) => runtime.run(recordPayment, ctx, input),
        allocate: (ctx, paymentId, allocations) =>
          runtime.run(allocatePayment, ctx, { paymentId, allocations }),
        unallocate: (ctx, paymentId, documentId) =>
          runtime.run(unallocatePayment, ctx, { paymentId, documentId }),
        get: (ctx, paymentId) => runtime.run(getPayment, ctx, { paymentId }),
        list: (ctx, filter = {}) => runtime.run(listPayments, ctx, filter),
        allocations: (ctx, paymentId) => runtime.run(listAllocations, ctx, { paymentId }),
        verify: (ctx) => runtime.run(verifyPayments, ctx, {}),
      }),
    },
    commands: [recordPayment, allocatePayment, unallocatePayment],
    queries: paymentsQueries,
    emits: ['payment.recorded', 'payment.allocated', 'payment.unallocated'],
    listensTo: [],
    permissions: ['payments.read', 'payments.write', 'payments.allocate'],
  })
}
