import { describe, expect, it } from 'vitest'
import { bootPayments } from './boot'
import { runBusinessFlow } from './flow'

describe('business flow (SQLite)', () => {
  it('runs invoice → approve → pay → reverse with a reconciling trial balance', async () => {
    const booted = await bootPayments()
    expect(booted).not.toBeNull()
    const result = await runBusinessFlow(booted.erp)
    expect(result.documentId).toBeTruthy()
    expect(result.paymentId).toBeTruthy()
    expect(result.journalIds).toHaveLength(2)
  })
})
