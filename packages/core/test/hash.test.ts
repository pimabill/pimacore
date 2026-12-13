import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { hexToBytes, sha256Hex } from '../src/hash'

const node = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

describe('sha256Hex', () => {
  it('matches the published test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    )
  })

  it('matches node:crypto across block boundaries, UTF-8 and bytes', () => {
    for (let length = 0; length <= 300; length += 1) {
      const bytes = randomBytes(length)
      expect(sha256Hex(new Uint8Array(bytes))).toBe(node(bytes))
    }
    const text = 'Invoice № 42 — UGX 75,000 ✓ 請求書'
    expect(sha256Hex(text)).toBe(node(text))
    const large = 'x'.repeat(1_000_003)
    expect(sha256Hex(large)).toBe(node(large))
  })

  it('round-trips hex', () => {
    const digest = sha256Hex('abc')
    expect(sha256Hex(hexToBytes(digest))).toBe(node(Buffer.from(digest, 'hex')))
    expect(() => hexToBytes('abc')).toThrow(TypeError)
  })
})
