import { ErpError, invalidInput } from '@pimacore/core'

/** Stock quantities are kept in millionths of the base unit. */
const MICRO_SCALE = 6
const MICRO = 10n ** BigInt(MICRO_SCALE)
const MAX_MICRO = 9_223_372_036_854_775_807n
const FACTOR_MAX_WHOLE_DIGITS = 12
const FACTOR_MAX_DECIMALS = 9
const DECIMAL = /^(\d+)(?:\.(\d+))?$/

/** The code for a quantity that does not convert to a whole number of millionths of the base unit. */
export const QUANTITY_PRECISION = 'QUANTITY_PRECISION'
/** The code for a unit the item has no conversion for. */
export const UNIT_UNKNOWN = 'UNIT_UNKNOWN'
/** The code for changing or removing a unit that stock moves already use. */
export const UNIT_IN_USE = 'UNIT_IN_USE'

interface Fixed {
  /** All digits, without the point. */
  readonly digits: bigint
  /** How many of them are after the point. */
  readonly scale: number
}

function parse(text: string, path: string): Fixed {
  const match = DECIMAL.exec(text.trim())
  if (match === null) {
    throw invalidInput(
      `${path} must be an exact, non-negative decimal string, received ${JSON.stringify(text)}.`,
      { path },
    )
  }
  const fraction = (match[2] ?? '').replace(/0+$/, '')
  return { digits: BigInt(`${match[1] ?? '0'}${fraction}`), scale: fraction.length }
}

function format(micro: bigint): string {
  const whole = micro / MICRO
  const fraction = (micro % MICRO).toString().padStart(MICRO_SCALE, '0').replace(/0+$/, '')
  return `${whole}${fraction === '' ? '' : `.${fraction}`}`
}

/** A factor in its shortest exact form: "050.50" becomes "50.5". Refuses zero and over-precise factors. */
export function normalizeFactor(factor: string): string {
  const parsed = parse(factor, 'factor')
  if (parsed.digits === 0n) {
    throw invalidInput(
      'A unit factor must be greater than zero.',
      { path: 'factor' },
      'Give how many base units one of this unit holds, for example 50 for a 50 kg bag.',
    )
  }
  const text = parsed.digits.toString().padStart(parsed.scale + 1, '0')
  const whole = text.slice(0, text.length - parsed.scale)
  if (parsed.scale > FACTOR_MAX_DECIMALS || whole.length > FACTOR_MAX_WHOLE_DIGITS) {
    throw invalidInput(
      `A unit factor allows at most ${FACTOR_MAX_WHOLE_DIGITS} digits before the point and ${FACTOR_MAX_DECIMALS} after it; received ${factor}.`,
      { path: 'factor' },
      'Pick a smaller or larger base unit so the factor is simpler.',
    )
  }
  const fraction = text.slice(text.length - parsed.scale)
  return parsed.scale === 0 ? whole : `${whole}.${fraction}`
}

/**
 * `quantity × factor` as an exact decimal string of at most six decimal
 * places. Pure integer arithmetic; fails with `QUANTITY_PRECISION` when the
 * result is not a whole number of millionths.
 */
export function convertToBase(
  quantity: string,
  factor: string,
  context: { itemId: string; unit: string; baseUnit: string },
): string {
  const amount = parse(quantity, 'quantity')
  const by = parse(factor, 'factor')
  const product = amount.digits * by.digits
  const scale = amount.scale + by.scale
  let micro: bigint
  if (scale <= MICRO_SCALE) {
    micro = product * 10n ** BigInt(MICRO_SCALE - scale)
  } else {
    const divisor = 10n ** BigInt(scale - MICRO_SCALE)
    if (product % divisor !== 0n) {
      throw new ErpError({
        code: QUANTITY_PRECISION,
        message: `${quantity.trim()} ${context.unit} is not a whole number of millionths of a ${context.baseUnit} (one ${context.unit} is ${factor} ${context.baseUnit}).`,
        fix: `Round the quantity so it converts exactly, or enter it in ${context.baseUnit}, which is counted to six decimal places.`,
        details: { itemId: context.itemId, unit: context.unit, quantity: quantity.trim(), factor },
      })
    }
    micro = product / divisor
  }
  if (micro > MAX_MICRO) {
    throw invalidInput(
      `${quantity.trim()} ${context.unit} is too large to keep as stock.`,
      { itemId: context.itemId, unit: context.unit },
      'Use a smaller quantity.',
    )
  }
  return format(micro)
}
