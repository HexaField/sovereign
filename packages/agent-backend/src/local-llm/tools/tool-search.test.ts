import { describe, expect, it } from 'vitest'
import type { ToolSchema } from '../inference.js'
import { createToolSearchRegistry } from './tool-search.js'
import { webFetchSchema } from './web-fetch.js'
import { WEB_SEARCH_DESCRIPTION } from '../../mcp/web-search-tools.js'

const tool = (name: string, description: string, properties: Record<string, unknown> = {}): ToolSchema => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties } }
})

// Names as the MCP client lists them; descriptions kept short and neutral, so the
// category is what finds them.
const BRIDGED = [
  tool('mcp__sovereign__cron_list', 'List the jobs'),
  tool('mcp__sovereign__notifications_send', 'Send to the user'),
  tool('mcp__sovereign__skill', 'Load one by name'),
  tool('mcp__sovereign__web_search', 'Returns results', { query: {} }),
  tool('mcp__sovereign__embeddings_search', 'Returns chunks', { query: {} }),
  tool('mcp__semble__search', 'Find code by meaning', { query: {} }),
  tool('mcp__codegraph__codegraph_explore', 'Returns source with the call path'),
  tool('mcp__code__edit', 'Change a declaration', { file: {}, ops: {} }),
  tool('mcp__ad4m__perspective_query', 'Query one')
]

const found = (query: string, max = 3) => {
  const registry = createToolSearchRegistry([webFetchSchema])
  registry.addSchemas(BRIDGED)
  const result = registry.execute({ query, max_results: max })
  return { content: result.content, loaded: registry.getLoadedSchemas().map((s) => s.function.name) }
}

describe('ToolSearch over bridged MCP tools', () => {
  it.each([
    ['schedule a job', 'mcp__sovereign__cron_list'],
    ['notify the user', 'mcp__sovereign__notifications_send'],
    ['load a skill', 'mcp__sovereign__skill'],
    ['semantic code search', 'mcp__semble__search'],
    ['who calls this function', 'mcp__codegraph__codegraph_explore'],
    ['edit a symbol', 'mcp__code__edit'],
    ['ad4m perspective', 'mcp__ad4m__perspective_query'],
    ['fetch a web page', 'WebFetch'],
    ['web search', 'mcp__sovereign__web_search'],
    ['search the web', 'mcp__sovereign__web_search'],
    ['search the internet for news', 'mcp__sovereign__web_search'],
    ['semantic search of my notes', 'mcp__sovereign__embeddings_search'],
    ['search the embeddings index', 'mcp__sovereign__embeddings_search'],
    ['search code', 'mcp__semble__search']
  ])('"%s" finds %s first', (query, name) => {
    const { loaded } = found(query, 1)
    expect(loaded).toEqual([name])
  })

  it('a server name finds the server’s tools', () => {
    const { loaded } = found('sovereign', 5)
    expect(loaded.sort()).toEqual([
      'mcp__sovereign__cron_list',
      'mcp__sovereign__embeddings_search',
      'mcp__sovereign__notifications_send',
      'mcp__sovereign__skill',
      'mcp__sovereign__web_search'
    ])
  })

  it('returns the found schema by its full name and loads it', () => {
    const { content, loaded } = found('cron', 1)
    expect(content).toContain('## mcp__sovereign__cron_list')
    expect(loaded).toEqual(['mcp__sovereign__cron_list'])
  })
})

describe('ToolSearch query terms', () => {
  it('drops terms shorter than three letters: "a" and "to" sit in every tool', () => {
    expect(found('a cron to me', 10).loaded).toEqual(['mcp__sovereign__cron_list'])
  })
})

describe('turn-start loading (loadFor)', () => {
  // A catalogue of a session's size (Sovereign alone lists dozens): the score floor is set for one.
  const FILLER = Array.from({ length: 40 }, (_, i) => tool(`mcp__other__gadget_${i}`, `Gadget number ${i}`))
  const registry = () => {
    const r = createToolSearchRegistry([webFetchSchema])
    r.addSchemas([...BRIDGED, ...FILLER])
    return r
  }

  it('loads the tool a message names and nothing for small talk', () => {
    const r = registry()
    expect(r.loadFor('hello there, how are you?')).toEqual([])
    expect(r.loadFor('fetch https://example.com for me')).toEqual(['WebFetch'])
    expect(r.loadedNames()).toEqual(['WebFetch'])
  })

  it('appends: a later load goes after the earlier ones, and a loaded tool does not move', () => {
    const r = registry()
    r.execute({ query: 'cron', max_results: 1 })
    expect(r.loadFor('fetch the web page')).toEqual(['WebFetch'])
    expect(r.loadFor('fetch it again, then send it to the user')).toEqual(['mcp__sovereign__notifications_send'])
    expect(r.getLoadedSchemas().map((s) => s.function.name)).toEqual([
      'mcp__sovereign__cron_list',
      'WebFetch',
      'mcp__sovereign__notifications_send'
    ])
  })

  it('keeps the loaded names it starts with, in order, and sends each once its schema is listed', () => {
    const r = createToolSearchRegistry([webFetchSchema], ['mcp__semble__search', 'WebFetch'])
    // The MCP tools are not listed yet: only WebFetch has a schema.
    expect(r.getLoadedSchemas().map((s) => s.function.name)).toEqual(['WebFetch'])
    r.addSchemas(BRIDGED)
    expect(r.getLoadedSchemas().map((s) => s.function.name)).toEqual(['mcp__semble__search', 'WebFetch'])
    expect(r.loadedNames()).toEqual(['mcp__semble__search', 'WebFetch'])
  })
})

describe('ToolSearch over the real web_search description', () => {
  // The real text names WebFetch and pages, so check that fetch and search still part.
  const registry = () => {
    const r = createToolSearchRegistry([webFetchSchema])
    r.addSchemas([tool('mcp__sovereign__web_search', WEB_SEARCH_DESCRIPTION, { query: {}, limit: {} })])
    return r
  }
  it.each([
    ['web search', 'mcp__sovereign__web_search'],
    ['search the web', 'mcp__sovereign__web_search'],
    ['fetch a web page', 'WebFetch'],
    ['fetch a url', 'WebFetch']
  ])('"%s" finds %s first', (query, name) => {
    const r = registry()
    r.execute({ query, max_results: 1 })
    expect(r.getLoadedSchemas().map((s) => s.function.name)).toEqual([name])
  })

  it('"google" finds web_search, beside WebFetch in the same category', () => {
    const r = registry()
    // One word: "the" would match every description.
    r.execute({ query: 'google' })
    expect(r.getLoadedSchemas().map((s) => s.function.name)).toContain('mcp__sovereign__web_search')
  })
})
