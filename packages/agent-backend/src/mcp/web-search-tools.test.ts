import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSovereignMcpServer, type SovereignToolDeps } from './mcp-server.js'
import { formatSearxng, searchSearxng, type WebSearchMcpDeps } from './web-search-tools.js'

// A fake SearXNG on a random port: each test sets `reply`, the server records the queries.
let server: http.Server
let base: string
let queries: URLSearchParams[]
let reply: (res: http.ServerResponse) => void

beforeEach(async () => {
  queries = []
  reply = (res) => json(res, 200, { results: [] })
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname !== '/search') return json(res, 404, {})
    queries.push(url.searchParams)
    reply(res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

const RESULTS = {
  query: 'model context protocol',
  answers: ['MCP is an open protocol.'],
  results: [
    {
      title: 'Model Context Protocol',
      url: 'https://example.org/mcp',
      content: 'An open   protocol\nfor tools.',
      engine: 'duckduckgo',
      publishedDate: '2026-05-01T10:00:00'
    },
    { title: 'Spec', url: 'https://example.org/spec', content: '', engines: ['brave'], publishedDate: null },
    { title: 'Third', url: 'https://example.org/3', content: 'three' }
  ],
  unresponsive_engines: []
}

function deps(session: string | undefined, kinds: Record<string, string>, url: () => string): SovereignToolDeps {
  const none = vi.fn()
  const webSearch: WebSearchMcpDeps = { searxngUrl: url, backendKindOf: (k) => kinds[k] }
  return {
    cron: { createUserMessageCron: none, list: none, remove: none },
    sessions: { list: none, send: none, history: none },
    agents: { list: none, spawn: none, stop: none },
    notifications: { send: none },
    planning: { createIssue: none, updateIssue: none },
    orgs: { list: () => [] },
    meetings: { list: none, read: none },
    browser: { open: none, act: none, close: none },
    currentSessionKey: () => session,
    webSearch
  } as unknown as SovereignToolDeps
}

const tools = (d: SovereignToolDeps): Record<string, any> =>
  (createSovereignMcpServer(d) as any).instance?._registeredTools ?? {}
const call = (t: Record<string, any>, args: Record<string, unknown>) =>
  (t.web_search.handler ?? t.web_search.callback)(t.web_search.inputSchema.parse(args), {})

const LOCAL = 'agent:main:thread:t1'
const ACP = 'agent:main:thread:t2'
const CLAUDE = 'agent:main:thread:t3'
const KINDS = { [LOCAL]: 'local-llm', [ACP]: 'acp', [CLAUDE]: 'claude-code' }

describe('web_search MCP tool', () => {
  it('is registered for a non-Claude caller when a SearXNG URL is set', () => {
    const on = () => base
    expect('web_search' in tools(deps(LOCAL, KINDS, on))).toBe(true)
    expect('web_search' in tools(deps(ACP, KINDS, on))).toBe(true)
    // Claude Code has its own WebSearch; the shared in-process server (no caller) is Claude Code's.
    expect('web_search' in tools(deps(CLAUDE, KINDS, on))).toBe(false)
    expect('web_search' in tools(deps(undefined, KINDS, on))).toBe(false)
    // No URL: the tool is off.
    expect('web_search' in tools(deps(LOCAL, KINDS, () => ''))).toBe(false)
    expect('web_search' in tools(deps(LOCAL, KINDS, () => '  '))).toBe(false)
  })

  it('sends the query and its filters to SearXNG and returns a numbered list', async () => {
    reply = (res) => json(res, 200, RESULTS)
    const res = await call(tools(deps(LOCAL, KINDS, () => `${base}/`)), {
      query: 'model context protocol',
      limit: 2,
      timeRange: 'month',
      category: 'it'
    })
    expect(res.isError).toBeUndefined()
    expect(res.content[0].text).toBe(
      [
        'Answer: MCP is an open protocol.',
        '',
        '1. Model Context Protocol — https://example.org/mcp — An open protocol for tools. (2026-05-01)',
        '2. Spec — https://example.org/spec'
      ].join('\n')
    )
    expect(queries).toHaveLength(1)
    const q = queries[0]
    expect(Object.fromEntries(q)).toEqual({
      q: 'model context protocol',
      format: 'json',
      time_range: 'month',
      categories: 'it'
    })
  })

  it('reads the URL at each call: an unset URL is an error', async () => {
    let url = base
    const t = tools(deps(LOCAL, KINDS, () => url))
    url = ''
    const res = await call(t, { query: 'x' })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('webSearch.searxngUrl')
  })

  it('answers an HTTP error as an error', async () => {
    reply = (res) => json(res, 403, {})
    const res = await call(tools(deps(LOCAL, KINDS, () => base)), { query: 'x' })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('403')
    expect(res.content[0].text).toContain('json')
  })

  it('refuses a limit out of range', () => {
    const t = tools(deps(LOCAL, KINDS, () => base))
    expect(() => t.web_search.inputSchema.parse({ query: 'x', limit: 21 })).toThrow()
    expect(() => t.web_search.inputSchema.parse({ query: 'x', limit: 0 })).toThrow()
    expect(() => t.web_search.inputSchema.parse({ query: 'x', timeRange: 'week' })).toThrow()
  })
})

describe('searchSearxng', () => {
  it('stops waiting after the timeout', async () => {
    reply = () => {} // never answers
    const started = Date.now()
    await expect(searchSearxng(base, { query: 'x' }, 200)).rejects.toThrow(/did not answer in 0.2 s/)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('names a server that cannot be reached', async () => {
    const gone = base
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    server = http.createServer().listen(0) // afterEach closes this one
    await expect(searchSearxng(gone, { query: 'x' }, 2000)).rejects.toThrow(`SearXNG at ${gone} failed`)
  })

  it('refuses a reply that is not JSON', async () => {
    reply = (res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<html></html>')
    }
    await expect(searchSearxng(base, { query: 'x' }, 2000)).rejects.toThrow(/not JSON/)
  })
})

describe('formatSearxng', () => {
  it('names the failed engines when no result came back', () => {
    const text = formatSearxng(
      {
        results: [],
        unresponsive_engines: [
          ['google', 'timeout'],
          ['brave', 'too many requests']
        ]
      },
      'x',
      8
    )
    expect(text).toBe('No results for "x". Engines that failed: google (timeout), brave (too many requests).')
  })

  it('says there are no results', () => {
    expect(formatSearxng({ results: [] }, 'x', 8)).toBe('No results for "x".')
  })

  it('takes answers as objects too, and cuts a long snippet', () => {
    const text = formatSearxng(
      {
        answers: [{ answer: '42', url: 'https://example.org/a' }],
        results: [{ title: 'T', url: 'u', content: 'a'.repeat(400) }]
      },
      'x',
      8
    )
    expect(text.split('\n')[0]).toBe('Answer: 42 (https://example.org/a)')
    expect(text).toContain(`1. T — u — ${'a'.repeat(299)}…`)
  })
})
