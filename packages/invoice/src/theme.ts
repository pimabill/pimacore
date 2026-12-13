import { ErpError, knownErrorCodes } from '@pimacore/core'

/** How a rendered document looks. Every value is a CSS value. */
export interface InvoiceTheme {
  /** Headings, rules and the total. */
  readonly accent: string
  /** Text on the accent colour. */
  readonly accentText: string
  readonly text: string
  readonly muted: string
  readonly border: string
  readonly background: string
  /** Table header and totals background. */
  readonly surface: string
  readonly fontFamily: string
  readonly headingFontFamily: string
  readonly fontSize: string
  readonly radius: string
  readonly logoHeight: string
  readonly pageSize: 'A4' | 'A5' | 'Letter' | 'Legal'
  readonly pageMargin: string
}

const sans = "'Inter', 'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif"

export const themes = {
  classic: {
    accent: '#1f3a5f',
    accentText: '#ffffff',
    text: '#1c1f24',
    muted: '#5f6b7a',
    border: '#d9dee5',
    background: '#ffffff',
    surface: '#f4f6f9',
    fontFamily: sans,
    headingFontFamily: sans,
    fontSize: '10pt',
    radius: '4px',
    logoHeight: '48px',
    pageSize: 'A4',
    pageMargin: '16mm',
  },
  modern: {
    accent: '#0f766e',
    accentText: '#ffffff',
    text: '#111827',
    muted: '#6b7280',
    border: '#e5e7eb',
    background: '#ffffff',
    surface: '#f0fdfa',
    fontFamily: sans,
    headingFontFamily: sans,
    fontSize: '10pt',
    radius: '10px',
    logoHeight: '56px',
    pageSize: 'A4',
    pageMargin: '14mm',
  },
  mono: {
    accent: '#111111',
    accentText: '#ffffff',
    text: '#111111',
    muted: '#555555',
    border: '#cccccc',
    background: '#ffffff',
    surface: '#f2f2f2',
    fontFamily: "'IBM Plex Mono', 'SFMono-Regular', Menlo, Consolas, monospace",
    headingFontFamily: "'IBM Plex Mono', 'SFMono-Regular', Menlo, Consolas, monospace",
    fontSize: '9.5pt',
    radius: '0',
    logoHeight: '40px',
    pageSize: 'A4',
    pageMargin: '15mm',
  },
} as const satisfies Record<string, InvoiceTheme>

// Colours, lengths and font lists only: nothing that can close the style
// element, start a rule, or fetch a resource.
const SAFE_VALUE = /^[\w\s#%(),.'"+-]+$/
const UNSAFE_WORD = /url\s*\(|expression\s*\(|@import|\\/i

/**
 * A theme from a base and overrides, such as a tenant's brand colour. Values
 * are checked, so themes stored per tenant are safe to render.
 */
export function defineTheme(
  overrides: Partial<InvoiceTheme>,
  base: InvoiceTheme = themes.classic,
): InvoiceTheme {
  const theme = { ...base, ...overrides }
  for (const [key, value] of Object.entries(theme)) {
    if (typeof value !== 'string' || !SAFE_VALUE.test(value) || UNSAFE_WORD.test(value)) {
      throw new ErpError({
        code: knownErrorCodes.INVALID_INPUT,
        message: `Theme value ${key} is not a plain CSS value: ${JSON.stringify(value)}.`,
        fix: 'Use a colour, a length or a font list, such as #0f766e, 10pt or Inter, sans-serif.',
        details: { key },
      })
    }
  }
  if (!['A4', 'A5', 'Letter', 'Legal'].includes(theme.pageSize)) {
    throw new ErpError({
      code: knownErrorCodes.INVALID_INPUT,
      message: `Page size ${theme.pageSize} is not supported.`,
      fix: 'Use A4, A5, Letter or Legal.',
    })
  }
  return theme
}

/** The theme as CSS custom properties on `.pc-invoice`, plus the print page. */
export function themeCss(theme: InvoiceTheme): string {
  const checked = defineTheme(theme, theme)
  return `.pc-invoice{--pc-accent:${checked.accent};--pc-accent-text:${checked.accentText};--pc-text:${checked.text};--pc-muted:${checked.muted};--pc-border:${checked.border};--pc-background:${checked.background};--pc-surface:${checked.surface};--pc-font:${checked.fontFamily};--pc-heading-font:${checked.headingFontFamily};--pc-font-size:${checked.fontSize};--pc-radius:${checked.radius};--pc-logo-height:${checked.logoHeight}}
@page{size:${checked.pageSize};margin:${checked.pageMargin}}`
}
