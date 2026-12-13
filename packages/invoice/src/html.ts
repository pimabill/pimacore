const SAFE = Symbol('pimacore.safe-html')

/** HTML that is already escaped, or trusted. Make it with `html` or `raw`. */
export interface SafeHtml {
  readonly [SAFE]: true
  readonly value: string
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Escape text for an HTML element or a quoted attribute. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character)
}

/** Mark trusted markup as safe. Never pass it text a user typed. */
export function raw(markup: string): SafeHtml {
  return { [SAFE]: true, value: markup }
}

export function isSafeHtml(value: unknown): value is SafeHtml {
  return typeof value === 'object' && value !== null && SAFE in value
}

/**
 * Tagged template for markup. Every interpolated value is escaped unless it
 * is `SafeHtml`; arrays are joined; null, undefined and false render nothing.
 *
 * ```ts
 * html`<td>${line.description}</td>`
 * ```
 */
export function html(strings: TemplateStringsArray, ...values: readonly unknown[]): SafeHtml {
  let out = strings[0] ?? ''
  values.forEach((value, index) => {
    out += render(value) + (strings[index + 1] ?? '')
  })
  return raw(out)
}

function render(value: unknown): string {
  if (value === null || value === undefined || value === false) return ''
  if (isSafeHtml(value)) return value.value
  if (Array.isArray(value)) return value.map(render).join('')
  return escapeHtml(String(value))
}
