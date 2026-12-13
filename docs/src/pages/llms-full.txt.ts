import type { APIRoute } from 'astro'
import { ESSENTIALS, guidePages, plainMarkdown, SUMMARY } from '../llms'

/** Every hand-written guide in one Markdown document, for AI assistants. */
export const GET: APIRoute = async () => {
  const pages = await guidePages()
  const parts = [
    '# pimacore',
    '',
    `> ${SUMMARY}`,
    '',
    ...ESSENTIALS.map((rule) => `- ${rule}`),
    '',
    ...pages.map(
      (page) =>
        `---\n\n# ${page.data.title}\n\n${page.data.description ? `> ${page.data.description}\n\n` : ''}${plainMarkdown(page.body ?? '')}`,
    ),
  ]
  return new Response(parts.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })
}
