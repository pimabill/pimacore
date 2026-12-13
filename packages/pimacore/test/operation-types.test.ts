import { describe, expectTypeOf, it } from 'vitest'
import type { BalanceSheet, Money, PartyDetails, PimaCoreOperations } from '../src/index'

describe('PimaCoreOperations', () => {
  it('maps public operation names to their input and result types', () => {
    expectTypeOf<
      PimaCoreOperations['ledger.report.balance_sheet']['kind']
    >().toEqualTypeOf<'query'>()
    expectTypeOf<
      PimaCoreOperations['ledger.report.balance_sheet']['output']
    >().toEqualTypeOf<BalanceSheet>()
    expectTypeOf<PimaCoreOperations['ledger.report.balance_sheet']['input']>().toMatchTypeOf<{
      asOf: string
      currency: string
    }>()
    expectTypeOf<PimaCoreOperations['parties.party.get']['output']>().toEqualTypeOf<PartyDetails>()
    expectTypeOf<PimaCoreOperations['payments.payment.record']['kind']>().toEqualTypeOf<'command'>()
    expectTypeOf<
      PimaCoreOperations['payments.payment.record']['input']['amount']
    >().toEqualTypeOf<Money>()
  })

  it('leaves internal operations out', () => {
    expectTypeOf<'ledger.period.lock_for'>().not.toMatchTypeOf<keyof PimaCoreOperations>()
    expectTypeOf<'parties.party.names'>().not.toMatchTypeOf<keyof PimaCoreOperations>()
    expectTypeOf<'documents.allocation.apply'>().not.toMatchTypeOf<keyof PimaCoreOperations>()
  })
})
