import type { APIRoute } from 'astro'
import { ESSENTIALS, guidePages, SUMMARY, sectionsOf } from '../llms'

/** A short index for AI assistants (llmstxt.org format), linking to Markdown pages. */
export const GET: APIRoute = async ({ site }) => {
  const root = new URL(import.meta.env.BASE_URL.replace(/\/?$/, '/'), site ?? 'http://localhost')
  const link = (path: string) => new URL(path, root).href
  const sections = sectionsOf(await guidePages())

  const lines = [
    '# pimacore',
    '',
    `> ${SUMMARY}`,
    '',
    ...ESSENTIALS.map((rule) => `- ${rule}`),
    '',
    `The complete guides in one file: ${link('llms-full.txt')}`,
    '',
  ]
  for (const section of sections) {
    lines.push(`## ${section.title}`, '')
    for (const page of section.pages) {
      const description = page.data.description ? `: ${page.data.description}` : ''
      lines.push(`- [${page.data.title}](${link(`${page.id}.md`)})${description}`)
    }
    lines.push('')
  }
  lines.push(
    '## Optional',
    '',
    `- [API reference](${link('reference/api/readme/')}): generated from the TypeScript sources`,
    `- [Source code](https://github.com/pimabill/pimacore)`,
    '',
  )
  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })
}
