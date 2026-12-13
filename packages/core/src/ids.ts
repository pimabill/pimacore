/**
 * ULIDs: 48-bit milliseconds + 80-bit randomness, Crockford base32, 26 chars.
 *
 * Ids are generated in the application, never by the database. That removes
 * `INSERT ... RETURNING` from the critical path and makes the same code path
 * work on PostgreSQL, MySQL and SQLite.
 */
export type Id = string

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_CHARS = 10
const RANDOM_CHARS = 16
export const ID_LENGTH = TIME_CHARS + RANDOM_CHARS

const MAX_TIME = 281_474_976_710_655 // 2^48 - 1
const MAX_RANDOM = (1n << 80n) - 1n

let lastTime = -1
let lastRandom = 0n

function encode(value: bigint, length: number): string {
  let remaining = value
  let out = ''
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET.charAt(Number(remaining % 32n)) + out
    remaining /= 32n
  }
  return out
}

function decode(value: string): bigint {
  let out = 0n
  for (const char of value) {
    out = out * 32n + BigInt(ALPHABET.indexOf(char))
  }
  return out
}

// Web Crypto: global in Node 22 and every browser, so the kernel bundles for both.
function random80(): bigint {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(10))
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

/** Generate a monotonic ULID. Pass `now` only in tests. */
export function newId(now: number = Date.now()): Id {
  if (!Number.isInteger(now) || now < 0 || now > MAX_TIME) {
    throw new RangeError(`newId received an invalid timestamp: ${now}`)
  }

  let random: bigint
  if (now === lastTime) {
    random = lastRandom + 1n
    if (random > MAX_RANDOM) {
      now += 1
      random = random80()
    }
  } else {
    random = random80()
  }

  lastTime = now
  lastRandom = random

  return encode(BigInt(now), TIME_CHARS) + encode(random, RANDOM_CHARS)
}

const ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/

export function isId(value: string): boolean {
  return ID_PATTERN.test(value)
}

/** The timestamp encoded in a ULID. Useful for cursor pagination and debugging. */
export function idTime(id: Id): Date {
  if (!isId(id)) throw new RangeError(`Not a ULID: ${id}`)
  return new Date(Number(decode(id.slice(0, TIME_CHARS))))
}
