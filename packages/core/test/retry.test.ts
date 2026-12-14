import { describe, expect, it } from 'vitest'
import { ErpError, retryTransaction } from '../src'

const conflict = () =>
  new ErpError({
    code: 'RETRYABLE_CONFLICT',
    message: 'Lost a race.',
    fix: 'Retry the whole transaction.',
    retryable: true,
  })

describe('retryTransaction', () => {
  it('runs the transaction again after a retryable error and returns its result', async () => {
    let calls = 0
    const result = await retryTransaction(
      async () => {
        calls++
        if (calls < 3) throw conflict()
        return 'posted'
      },
      { delayMs: () => 0 },
    )
    expect(result).toBe('posted')
    expect(calls).toBe(3)
  })

  it('gives up after the last attempt and throws the last error', async () => {
    let calls = 0
    await expect(
      retryTransaction(
        async () => {
          calls++
          throw conflict()
        },
        { attempts: 2, delayMs: () => 0 },
      ),
    ).rejects.toMatchObject({ code: 'RETRYABLE_CONFLICT' })
    expect(calls).toBe(2)
  })

  it('does not retry errors that are not retryable', async () => {
    let calls = 0
    const refusal = new ErpError({ code: 'PERIOD_CLOSED', message: 'Closed.', fix: 'Reopen it.' })
    await expect(
      retryTransaction(async () => {
        calls++
        throw refusal
      }),
    ).rejects.toBe(refusal)
    await expect(
      retryTransaction(async () => {
        calls++
        throw new Error('connection reset')
      }),
    ).rejects.toThrow('connection reset')
    expect(calls).toBe(2)
  })

  it('refuses an attempt count below one', async () => {
    await expect(retryTransaction(async () => 1, { attempts: 0 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })
})
