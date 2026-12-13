import { getCollection } from 'astro:content'
import type { APIRoute, GetStaticPaths } from 'astro'
import { plainMarkdown } from '../llms'

/**
 * A Markdown mirror of every docs page at `<page>.md`, for AI assistants and
 * coding agents, which read Markdown far more efficiently than HTML.
 */
export const getStaticPaths: GetStaticPaths = async () => {
  const docs = await getCollection('docs')
  return docs
    .filter((entry) => entry.body !== undefined && entry.id !== 'index')
    .map((entry) => ({ params: { slug: entry.id }, props: { entry } }))
}

export const GET: APIRoute = ({ props }) => {
  const { entry } = props as { entry: Awaited<ReturnType<typeof getCollection<'docs'>>>[number] }
  const header = `# ${entry.data.title}\n\n${entry.data.description ? `> ${entry.data.description}\n\n` : ''}`
  return new Response(header + plainMarkdown(entry.body ?? ''), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  })
}
