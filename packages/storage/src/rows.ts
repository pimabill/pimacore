import { invalidInput } from '@pimacore/core'

/**
 * Row coercions at service boundaries. Drivers return integers as
 * number/string/bigint and timestamps as Date/string depending on engine
 * and client configuration; domain mapping always passes through these so
 * the rest of the kernel sees exactly one shape.
 */

/** Coerce a driver-returned integer (number, string or bigint) to bigint. */
export function toBigIntValue(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw invalidInput(`Driver returned a non-safe integer: ${value}`)
    }
    return BigInt(value)
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  // Decimal objects (Prisma returns one for SUM() on PostgreSQL and MySQL):
  // accepted only when the value is a whole number.
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toFixed?: unknown }).toFixed === 'function'
  ) {
    const text = String(value)
    const whole = /^(-?\d+)(?:\.0+)?$/.exec(text)
    if (whole?.[1] !== undefined) return BigInt(whole[1])
  }
  throw invalidInput(`Cannot read a bigint from ${String(value)}`)
}

/** Coerce a driver-returned boolean (boolean, 0/1, '0'/'1'/'true'/'false'). */
export function toBoolValue(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (value === 1 || value === 1n || value === '1' || value === 'true') return true
  if (value === 0 || value === 0n || value === '0' || value === 'false') return false
  throw invalidInput(`Cannot read a boolean from ${String(value)}`)
}

const SPACE_DATETIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/

/** Coerce a driver-returned timestamp (Date, ISO string, epoch) to an ISO string. */
export function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    // MySQL renders DATETIME as 'YYYY-MM-DD HH:MM:SS[.ffffff]' with no zone.
    // `new Date` would read that as local time and shift the instant; the
    // value was written from a UTC ISO string, so parse it back as UTC.
    const space = SPACE_DATETIME.exec(value)
    if (space !== null) return new Date(`${space[1]}T${space[2]}Z`).toISOString()
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
  }
  if (typeof value === 'number') return new Date(value).toISOString()
  throw invalidInput(`Cannot read a timestamp from ${String(value)}`)
}

export function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return String(value)
}

export function toNullableBigInt(value: unknown): bigint | null {
  if (value === null || value === undefined) return null
  return toBigIntValue(value)
}

export function toNullableBool(value: unknown): boolean | null {
  if (value === null || value === undefined) return null
  return toBoolValue(value)
}

export function toNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return toIsoString(value)
}
