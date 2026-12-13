export interface DateFormatOptions {
  readonly locale?: string | readonly string[] | undefined
  /** Default `medium`, e.g. 15 Jun 2026. */
  readonly style?: 'short' | 'medium' | 'long' | 'full'
}

/**
 * Format a calendar date (`YYYY-MM-DD`) as the same day everywhere: it is
 * read and printed in UTC, so no time zone can move it to the day before.
 */
export function formatDate(isoDate: string, options: DateFormatOptions = {}): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (match === null) throw new RangeError(`Not a calendar date: ${JSON.stringify(isoDate)}`)
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return new Intl.DateTimeFormat(options.locale as string | string[] | undefined, {
    dateStyle: options.style ?? 'medium',
    timeZone: 'UTC',
  }).format(date)
}

/** Today's calendar date in a time zone (default: the runtime's), as `YYYY-MM-DD`. */
export function today(timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

/** `YYYY-MM-DD` plus a number of days. */
export function addDays(isoDate: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (match === null) throw new RangeError(`Not a calendar date: ${JSON.stringify(isoDate)}`)
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days))
  return date.toISOString().slice(0, 10)
}
