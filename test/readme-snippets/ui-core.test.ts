// snippet:start
import { Money } from '@pimacore/core'
import { addDays, formatDate, formatMoney, parseMoney, today } from '@pimacore/ui-core'
import { expect, it } from 'vitest'

const total = Money.of(1_711_000n, 'UGX')
const shown = formatMoney(total, { locale: 'en-UG' })

// What a person typed in an amount field. It never rounds: too many decimals is an error.
const typed = parseMoney('1.234,50', 'EUR', { locale: 'de-DE' })
const amount = typed.ok ? typed.value : null
const tooPrecise = parseMoney('12.345', 'USD')

// Calendar days stay calendar days in every time zone.
const due = addDays('2026-06-15', 30)
const label = formatDate(due, { locale: 'en-GB', style: 'long' })
const startOfDay = today('Africa/Kampala')
// snippet:end

it('formats and parses exactly', () => {
  expect(shown).toMatch(/1,711,000/)
  expect(amount).toEqual(Money.of(123_450n, 'EUR'))
  expect(tooPrecise.ok).toBe(false)
  expect(due).toBe('2026-07-15')
  expect(label).toBe('15 July 2026')
  expect(startOfDay).toMatch(/^\d{4}-\d{2}-\d{2}$/)
})
