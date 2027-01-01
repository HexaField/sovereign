// The `web_search` tool: web search through a self-hosted SearXNG instance (config
// `webSearch.searxngUrl`), for harnesses that have no web search of their own. Claude Code has
// WebSearch, so a Claude Code caller does not get this tool.

import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { isNonClaudeCaller } from './caller-kind.js'

export interface WebSearchMcpDeps {
  /** Base URL of the SearXNG instance; empty turns the tool off. Read when tools are listed and at each call. */
  searxngUrl(): string
  /** The backend kind of a session (`claude-code`, `local-llm`, `acp`), when known. */
  backendKindOf(sessionKey: string): string | undefined
}

const WEB_SEARCH_TIMEOUT_MS = 20_000
const SNIPPET_CHARS = 300

export interface WebSearchArgs {
  query: string
  timeRange?: 'day' | 'month' | 'year'
  category?: 'general' | 'news' | 'science' | 'it'
}

/** The fields of a SearXNG JSON reply that the tool uses. */
export interface SearxngReply {
  results?: Array<{ title?: string; url?: string; content?: string; publishedDate?: string | null }>
  answers?: Array<string | { answer?: string; url?: string }>
  unresponsive_engines?: Array<[string, string]>
}

/** `GET <base>/search?format=json`; throws an error that names the instance and what went wrong. */
export async function searchSearxng(base: string, args: WebSearchArgs, timeoutMs: number): Promise<SearxngReply> {
  const root = base.trim().replace(/\/+$/, '')
  const params = new URLSearchParams({ q: args.query, format: 'json' })
  if (args.timeRange) params.set('time_range', args.timeRange)
  if (args.category) params.set('categories', args.category)
  let res: Response
  try {
    res = await fetch(`${root}/search?${params}`, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const e = err as Error & { cause?: Error }
    if (e.name === 'TimeoutError') throw new Error(`SearXNG at ${root} did not answer in ${timeoutMs / 1000} s.`)
    throw new Error(`SearXNG at ${root} failed: ${e.cause?.message ?? e.message}`)
  }
  if (!res.ok) {
    // SearXNG answers 403 to format=json unless its settings.yml lists json in search.formats.
    const hint = res.status === 403 ? ' Is the json format on (search.formats in its settings.yml)?' : ''
    throw new Error(`SearXNG at ${root} answered HTTP ${res.status}.${hint}`)
  }
  try {
    return (await res.json()) as SearxngReply
  } catch {
    throw new Error(`SearXNG at ${root} answered with something that is not JSON.`)
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Direct answers, then "n. title — url — snippet (date)"; with no result, the engines that failed. */
export function formatSearxng(reply: SearxngReply, query: string, limit: number): string {
  const answers = (reply.answers ?? []).map((a) =>
    typeof a === 'string' ? `Answer: ${oneLine(a)}` : `Answer: ${oneLine(a.answer ?? '')}${a.url ? ` (${a.url})` : ''}`
  )
  const results = (reply.results ?? []).slice(0, limit).map((r, i) => {
    let snippet = oneLine(r.content ?? '')
    if (snippet.length > SNIPPET_CHARS) snippet = `${snippet.slice(0, SNIPPET_CHARS - 1)}…`
    const date = /^\d{4}-\d{2}-\d{2}/.exec(r.publishedDate ?? '')?.[0]
    return `${i + 1}. ${oneLine(r.title ?? '') || r.url} — ${r.url}${snippet ? ` — ${snippet}` : ''}${date ? ` (${date})` : ''}`
  })
  if (!results.length && !answers.length) {
    const failed = (reply.unresponsive_engines ?? []).map(([name, reason]) => `${name} (${reason})`)
    return `No results for "${query}".${failed.length ? ` Engines that failed: ${failed.join(', ')}.` : ''}`
  }
  return [...answers, ...(answers.length && results.length ? [''] : []), ...results].join('\n')
}

export const WEB_SEARCH_DESCRIPTION =
  'Search the web. This tool sends the query to a search engine and returns search results: ' +
  'a numbered list of title, URL, snippet and date, and direct answers when there are some. ' +
  'It does not read the pages. To read a page, use WebFetch (or the fetch tool of your harness) with a URL from the results.'

const text = (t: string, isError?: true) => ({
  content: [{ type: 'text' as const, text: t }],
  ...(isError ? { isError } : {})
})

/** `web_search`, for a caller that is not a Claude Code session, when a SearXNG URL is set. */
export function webSearchTools(deps: WebSearchMcpDeps | undefined, caller: string | undefined): any[] {
  if (!deps || !isNonClaudeCaller(deps.backendKindOf, caller) || !deps.searxngUrl().trim()) return []
  return [
    tool(
      'web_search',
      WEB_SEARCH_DESCRIPTION,
      {
        query: z.string().min(1).describe('The search query.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('The maximum number of results. Default 8, maximum 20.'),
        timeRange: z
          .enum(['day', 'month', 'year'])
          .optional()
          .describe('Only results from the last day, month or year.'),
        category: z
          .enum(['general', 'news', 'science', 'it'])
          .optional()
          .describe('The kind of results. Default general. "it" is software and computing.')
      },
      async (args) => {
        const base = deps.searxngUrl().trim()
        if (!base) return text('Web search is off: config webSearch.searxngUrl is empty.', true)
        try {
          const reply = await searchSearxng(base, args, WEB_SEARCH_TIMEOUT_MS)
          return text(formatSearxng(reply, args.query, args.limit ?? 8))
        } catch (err) {
          return text((err as Error).message, true)
        }
      },
      { annotations: { readOnlyHint: true, openWorldHint: true } }
    )
  ]
}
