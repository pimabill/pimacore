import type { Money } from '@pimacore/core'

export type PaymentDirection = 'in' | 'out'
export type PaymentMethod = 'cash' | 'bank' | 'mobile_money' | 'card' | 'other'
export type PaymentStatus = 'recorded' | 'partially_allocated' | 'allocated'

export interface PaymentInput {
  readonly partyId: string
  readonly direction: PaymentDirection
  readonly amount: Money
  /** Defaults to today. */
  readonly occurredOn?: string
  /** Defaults to bank. */
  readonly method?: PaymentMethod
  readonly reference?: string
  readonly idempotencyKey: string
  /** Overrides the configured settlement (bank or cash) account for this payment. */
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
  readonly method: PaymentMethod
  readonly reference: string | null
  readonly amount: Money
  readonly allocated: Money
  readonly unallocated: Money
  readonly occurredOn: string
  readonly journalId: string
  readonly accountId: string
  readonly suspenseAccountId: string
  readonly status: PaymentStatus
  readonly createdAt: string
}

export interface PaymentAllocation {
  readonly id: string
  readonly paymentId: string
  readonly documentId: string
  readonly amount: Money
  readonly journalId: string
  readonly createdAt: string
}

export interface ListPaymentsFilter {
  readonly partyId?: string
  readonly status?: PaymentStatus
  readonly limit?: number
  readonly offset?: number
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

export interface PaymentIssue {
  readonly kind: 'allocation_mismatch' | 'status_mismatch' | 'document_paid_mismatch'
  /** The payment or document the issue is about. */
  readonly entityId: string
  readonly message: string
}

export interface PaymentsVerifyResult {
  readonly valid: boolean
  readonly paymentsChecked: number
  readonly documentsChecked: number
  readonly issues: readonly PaymentIssue[]
}
