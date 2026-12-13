import { ErpError, knownErrorCodes } from '@pimacore/core'
import { escapeHtml, raw } from '../html'
import type { InvoiceTemplate } from './types'

type Node =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'value'; readonly path: string }
  | { readonly kind: 'each'; readonly path: string; readonly body: Node[] }
  | {
      readonly kind: 'if'
      readonly path: string
      readonly negate: boolean
      readonly whenTrue: Node[]
      readonly whenFalse: Node[]
    }

const TAG = /\{\{\s*([#/]?)\s*([\w@.]+)?\s*([\w@.]*)\s*\}\}/g
const PATH = /^(@index|@number|this|[A-Za-z_][\w]*)(\.[A-Za-z_][\w]*)*$/

/**
 * A template from text, such as one a tenant edits in your settings screen.
 * The syntax is a small, logic-less subset of Mustache and Handlebars:
 *
 * - `{{buyer.name}}` prints a value of the view, always HTML-escaped
 * - `{{#each lines}}…{{/each}}` repeats, with `{{this.description}}` or just
 *   `{{description}}`, and `{{@number}}` (1, 2, …) inside
 * - `{{#if hasTax}}…{{else}}…{{/if}}` and `{{#unless …}}…{{/unless}}`
 *
 * Nothing can run code or print unescaped markup, and `css` may not load
 * resources, so stored templates are safe to render. Paths are those of
 * `InvoiceView`; an unknown path prints nothing.
 */
export function compileTemplate(
  source: string,
  options: { readonly name?: string; readonly css?: string } = {},
): InvoiceTemplate {
  const css = options.css ?? ''
  if (/<|url\s*\(|@import|expression\s*\(|\\/i.test(css)) {
    throw invalid(
      'Template CSS may not contain <, url(), @import, expression() or backslashes.',
      'Style with colours, sizes and the theme variables, such as var(--pc-accent), and set the logo through logoUrl.',
    )
  }
  const nodes = parse(source)
  return {
    name: options.name ?? 'custom',
    css,
    body: (view) => raw(render(nodes, [view as unknown as Scope], {})),
  }
}

type Scope = Readonly<Record<string, unknown>>

function parse(source: string): Node[] {
  const root: Node[] = []
  const stack: {
    kind: 'each' | 'if' | 'unless'
    path: string
    nodes: Node[]
    otherwise: Node[] | null
    at: number
  }[] = []
  const current = () => {
    const top = stack.at(-1)
    if (top === undefined) return root
    return top.otherwise ?? top.nodes
  }
  let last = 0
  for (const match of source.matchAll(TAG)) {
    const at = match.index
    if (at > last) current().push({ kind: 'text', text: source.slice(last, at) })
    last = at + match[0].length
    const [, sigil = '', word = '', argument = ''] = match
    if (sigil === '#') {
      if (word !== 'each' && word !== 'if' && word !== 'unless') {
        throw invalid(
          `Unknown block {{#${word}}} at character ${at}.`,
          'Use {{#each}}, {{#if}} or {{#unless}}.',
        )
      }
      checkPath(argument, at)
      stack.push({ kind: word, path: argument, nodes: [], otherwise: null, at })
    } else if (sigil === '/') {
      const top = stack.pop()
      if (top === undefined || top.kind !== word) {
        throw invalid(
          `{{/${word}}} at character ${at} closes nothing open.`,
          top === undefined
            ? `Remove it, or open a {{#${word}}} before it.`
            : `Close {{#${top.kind}}} first, with {{/${top.kind}}}.`,
        )
      }
      const node: Node =
        top.kind === 'each'
          ? { kind: 'each', path: top.path, body: top.nodes }
          : {
              kind: 'if',
              path: top.path,
              negate: top.kind === 'unless',
              whenTrue: top.nodes,
              whenFalse: top.otherwise ?? [],
            }
      current().push(node)
    } else if (word === 'else' && argument === '') {
      const top = stack.at(-1)
      if (top === undefined || top.kind === 'each' || top.otherwise !== null) {
        throw invalid(
          `{{else}} at character ${at} is not inside an {{#if}} or {{#unless}}.`,
          'Move it inside the block, once.',
        )
      }
      top.otherwise = []
    } else {
      if (argument !== '')
        throw invalid(
          `Unexpected {{${word} ${argument}}} at character ${at}.`,
          'Print one value per tag, such as {{buyer.name}}.',
        )
      checkPath(word, at)
      current().push({ kind: 'value', path: word })
    }
  }
  const open = stack.at(-1)
  if (open !== undefined) {
    throw invalid(
      `{{#${open.kind} ${open.path}}} at character ${open.at} is never closed.`,
      `Add {{/${open.kind}}} where the block ends.`,
    )
  }
  if (last < source.length) root.push({ kind: 'text', text: source.slice(last) })
  return root
}

function checkPath(path: string, at: number): void {
  if (!PATH.test(path)) {
    throw invalid(
      `${JSON.stringify(path)} at character ${at} is not a value path.`,
      'Write a path of the view, such as seller.name or lines.',
    )
  }
}

function render(
  nodes: readonly Node[],
  scopes: readonly Scope[],
  loop: { index?: number },
): string {
  let out = ''
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        out += node.text
        break
      case 'value':
        out += escapeHtml(print(lookup(node.path, scopes, loop)))
        break
      case 'each': {
        const list = lookup(node.path, scopes, loop)
        if (!Array.isArray(list)) break
        list.forEach((item: unknown, index) => {
          const scope: Scope =
            typeof item === 'object' && item !== null ? (item as Scope) : { this: item }
          out += render(node.body, [scope, ...scopes], { index })
        })
        break
      }
      case 'if': {
        const truthy = isTruthy(lookup(node.path, scopes, loop))
        out += render(truthy !== node.negate ? node.whenTrue : node.whenFalse, scopes, loop)
        break
      }
    }
  }
  return out
}

function lookup(path: string, scopes: readonly Scope[], loop: { index?: number }): unknown {
  if (path === '@index') return loop.index
  if (path === '@number') return loop.index === undefined ? undefined : loop.index + 1
  const parts = path.split('.')
  if (parts[0] === 'this') {
    const head = scopes[0]
    if (parts.length === 1) return head !== undefined && 'this' in head ? head.this : head
    return walk(head, parts.slice(1))
  }
  for (const scope of scopes) {
    if (Object.hasOwn(scope, parts[0] ?? '')) return walk(scope, parts)
  }
  return undefined
}

function walk(value: unknown, parts: readonly string[]): unknown {
  let current = value
  for (const part of parts) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, part))
      return undefined
    current = (current as Scope)[part]
  }
  return current
}

function print(value: unknown): string {
  if (value === null || value === undefined || typeof value === 'object') {
    // Money prints as its decimal; other objects and arrays print nothing.
    if (typeof value === 'object' && value !== null && 'toDecimalString' in value) {
      return String(value)
    }
    return ''
  }
  return String(value)
}

function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  return value !== null && value !== undefined && value !== false && value !== '' && value !== 0
}

function invalid(message: string, fix: string): ErpError {
  return new ErpError({ code: knownErrorCodes.INVALID_INPUT, message, fix })
}
