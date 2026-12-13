/**
 * The wire format: bigints as decimal strings, Money as
 * `{ amount: "<minor units>", currency }` (through `Money.toJSON`), and
 * dates as ISO strings. The same shape operation input schemas accept.
 */
export function encodeJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === 'bigint' ? entry.toString() : entry,
  )
}
