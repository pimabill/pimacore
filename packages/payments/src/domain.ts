import { createHash } from 'node:crypto'
import type { Money } from '@pimacore/core'
import type { PaymentDirection, PaymentStatus } from './types'

export function statusOf(amountMinor: bigint, allocatedMinor: bigint): PaymentStatus {
  if (allocatedMinor === 0n) return 'recorded'
  return allocatedMinor >= amountMinor ? 'allocated' : 'partially_allocated'
}

/** Money in debits the settlement account and credits suspense; money out the reverse. */
export function paymentLines(
  direction: PaymentDirection,
  amount: Money,
  accounts: { accountId: string; suspenseAccountId: string },
): { accountId: string; amount: Money }[] {
  return direction === 'in'
    ? [
        { accountId: accounts.accountId, amount },
        { accountId: accounts.suspenseAccountId, amount: amount.negate() },
      ]
    : [
        { accountId: accounts.suspenseAccountId, amount },
        { accountId: accounts.accountId, amount: amount.negate() },
      ]
}

/** An allocation clears suspense against the document's receivable (in) or payable (out). */
export function allocationLines(
  direction: string,
  amount: Money,
  suspenseAccountId: string,
  settlementAccountId: string,
): { accountId: string; amount: Money }[] {
  return direction === 'in'
    ? [
        { accountId: suspenseAccountId, amount },
        { accountId: settlementAccountId, amount: amount.negate() },
      ]
    : [
        { accountId: settlementAccountId, amount },
        { accountId: suspenseAccountId, amount: amount.negate() },
      ]
}

export function requestHash(payload: Readonly<Record<string, string | null>>): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
}
