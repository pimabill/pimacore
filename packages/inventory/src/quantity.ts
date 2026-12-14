import { invalidInput } from '@pimacore/core'

/** Quantities are stored exactly as integers of millionths of a unit. */
export const QUANTITY_SCALE = 6
const FACTOR = 10n ** BigInt(QUANTITY_SCALE)
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/

/** Parse an exact decimal string into micro-units. Refuses more than six decimal places. */
export function toMicro(quantity: string, path = 'quantity'): bigint {
  const match = DECIMAL.exec(quantity.trim())
  if (match === null) {
    throw invalidInput(
      `${path} must be an exact decimal string, received ${JSON.stringify(quantity)}.`,
      {
        path,
      },
    )
  }
  const fraction = match[3] ?? ''
  if (fraction.replace(/0+$/, '').length > QUANTITY_SCALE) {
    throw invalidInput(
      `${path} has more than ${QUANTITY_SCALE} decimal places: ${quantity}.`,
      { path },
      `Round the quantity to at most ${QUANTITY_SCALE} decimal places, or count in a smaller unit.`,
    )
  }
  const whole = BigInt(match[2] ?? '0')
  const part = BigInt((fraction + '0'.repeat(QUANTITY_SCALE)).slice(0, QUANTITY_SCALE))
  const value = whole * FACTOR + part
  return match[1] === '-' ? -value : value
}

/** Micro-units back to the shortest exact decimal string: 2500000n is "2.5". */
export function fromMicro(micro: bigint): string {
  const negative = micro < 0n
  const absolute = negative ? -micro : micro
  const whole = absolute / FACTOR
  const fraction = (absolute % FACTOR).toString().padStart(QUANTITY_SCALE, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${fraction === '' ? '' : `.${fraction}`}`
}
