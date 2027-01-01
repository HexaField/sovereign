// Progressive tool disclosure for local-llm — mirrors Claude Code's deferred
// tool pattern. Models start with core tools + a ToolSearch meta-tool. When
// the model needs a capability beyond the core set, it calls ToolSearch with
// a query; the search returns matching tool schemas that get added to the
// active set for subsequent loop iterations. At each user turn's start the
// harness also loads the tools the message asks for (`loadFor`, BM25). Loaded
// tools only append, so the request's tools array keeps its prefix.
//
// This keeps the per-request token budget small (~7 core tools vs 98+)
// while giving models access to the full tool inventory on demand.

import type { ToolSchema } from '../inference.js'
import type { ToolResult } from './index.js'
import { createBm25Index, tokenize, type Bm25Index } from './bm25.js'

/** Turn-start loading: at most this many tools per user message. */
export const TURN_LOAD_MAX = 5
/** A tool loads at turn start only at or above this BM25 score (about one distinctive word of its
 *  name, or two of its description)... */
export const TURN_LOAD_MIN_SCORE = 4
/** ...and when its rank (score times the share of the message's terms it holds) is at or above
 *  this share of the best rank: a tool that matches one word of three gives way to one that
 *  matches two ("what tasks are open" is task_list, not browser_open). */
const TURN_LOAD_MIN_SHARE = 0.7
/** "What tasks are open", "which crons run", "show me the threads": a question of what there
 *  is asks for a list, though it never says so. */
const LIST_QUESTION = /^\s*(what|which|show( me)?|are there|any)\b/i

// ── Schema for the ToolSearch meta-tool ─────────────────────────────────

export const toolSearchSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'ToolSearch',
    description:
      'Search for additional tools by keyword or capability. Returns matching tool schemas ' +
      'that become available for use in subsequent calls. Use this when you need a capability ' +
      'not provided by the core tools (Read, Write, Edit, Bash, Grep, Glob, LS).\n\n' +
      'Tools from MCP servers are named mcp__<server>__<tool> (for example mcp__sovereign__cron_list); ' +
      'a server name as the query finds all of its tools.\n\n' +
      'Available tool categories:\n' +
      '- "cron" / "schedule" — create, list, delete scheduled jobs\n' +
      '- "sessions" / "threads" — list, send to, read history from other threads\n' +
      '- "agents" / "subagent" — spawn and list subagents\n' +
      '- "browser" — open, act on, close browser sessions\n' +
      '- "web" / "fetch" / "http" / "web search" / "google" — search the web, fetch web pages and APIs\n' +
      '- "notifications" / "notify" — send push notifications\n' +
      '- "planning" / "issues" — create and update planning nodes/issues\n' +
      '- "orgs" / "meetings" — list orgs, read meeting transcripts\n' +
      '- "embeddings" / "index" — semantic search and indexing of notes and documents\n' +
      '- "skill" — list and load skills (task instructions)\n' +
      '- "semble" / "code search" — find code by meaning\n' +
      '- "codegraph" / "callers" / "explore" — symbol source, callers and call paths\n' +
      '- "code" / "edit symbol" — edit code by naming a symbol\n' +
      '- "ad4m" / "perspective" / "entity" / "note" / "link" — AD4M knowledge graph\n\n' +
      'Pass a keyword query to find relevant tools. Returns up to 10 matching tool schemas.',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description:
            'Keyword query to search for tools. Examples: "schedule a cron job", "fetch a web page", ' +
            '"send a notification", "search code", "create an entity".'
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Maximum number of tool schemas to return. Defaults to 10.'
        }
      },
      additionalProperties: false
    }
  }
}

// ── Search index entry ──────────────────────────────────────────────────

interface ToolEntry {
  schema: ToolSchema
  /** Lowercase searchable text: tool name + description + param names. */
  searchText: string
  /** Category tag for grouped matching. */
  category: string
}

// ── Keyword → category mapping ──────────────────────────────────────────

const CATEGORY_KEYWORDS: Record<string, string[]> = {
  cron: ['cron', 'schedule', 'timer', 'interval', 'recurring', 'oneshot', 'job'],
  sessions: ['session', 'thread', 'send', 'history', 'message'],
  agents: ['agent', 'subagent', 'spawn', 'worker'],
  browser: ['browser', 'navigate', 'click', 'screenshot', 'webpage', 'tab'],
  web: ['web', 'fetch', 'http', 'url', 'download', 'request', 'api', 'google', 'internet'],
  notifications: ['notification', 'notify', 'alert', 'push'],
  planning: ['planning', 'issue', 'project', 'ticket', 'task', 'node'],
  orgs: ['org', 'organization', 'workspace', 'meeting', 'transcript'],
  embeddings: ['embedding', 'vector', 'semantic', 'index', 'collection'],
  skill: ['skill', 'instructions', 'playbook'],
  semble: ['semble', 'code search', 'find related'],
  codegraph: ['codegraph', 'caller', 'calls', 'callee', 'call path', 'blast', 'explore', 'architecture', 'flow'],
  code: ['edit', 'symbol', 'rename', 'refactor', 'declaration'],
  ad4m: [
    'ad4m',
    'perspective',
    'entity',
    'note',
    'link',
    'subject',
    'neighbourhood',
    'did',
    'knowledge',
    'graph',
    'flux'
  ]
}

/** MCP servers whose tools all share one category, by the `mcp__<server>__` prefix. */
const SERVER_CATEGORIES: Record<string, string> = {
  ad4m: 'ad4m',
  semble: 'semble',
  codegraph: 'codegraph',
  code: 'code'
}

function categorize(schema: ToolSchema): string {
  const name = schema.function.name.toLowerCase()
  const server = /^mcp__(.+?)__/.exec(name)?.[1]
  if (server && SERVER_CATEGORIES[server]) return SERVER_CATEGORIES[server]
  const tool = server ? name.slice(`mcp__${server}__`.length) : name
  if (tool.startsWith('ad4m_')) return 'ad4m'
  if (tool === 'skill') return 'skill'
  if (tool.includes('cron')) return 'cron'
  if (tool.includes('session')) return 'sessions'
  if (tool.includes('agent')) return 'agents'
  if (tool.includes('browser')) return 'browser'
  if (tool.includes('webfetch') || tool.includes('web_fetch') || tool === 'web_search') return 'web'
  if (tool.includes('notification')) return 'notifications'
  if (tool.includes('issue') || tool.includes('planning')) return 'planning'
  if (tool.includes('org') || tool.includes('meeting')) return 'orgs'
  if (tool.includes('embedding')) return 'embeddings'
  return 'other'
}

/** Short and filler words ("a", "the", "who") match a keyword inside every category;
 *  only content words pick a category. */
const STOP_WORDS = new Set(['the', 'this', 'that', 'who', 'how', 'what', 'for', 'and', 'with', 'does', 'use'])

function buildSearchText(schema: ToolSchema): string {
  const fn = schema.function
  const parts = [fn.name, fn.description ?? '']
  const params = fn.parameters as Record<string, unknown> | undefined
  if (params?.properties && typeof params.properties === 'object') {
    for (const key of Object.keys(params.properties as object)) {
      parts.push(key)
    }
  }
  return parts.join(' ').toLowerCase()
}

// ── ToolSearch registry ─────────────────────────────────────────────────

export interface ToolSearchRegistry {
  /** Execute a ToolSearch query — returns matching schemas as a tool result. */
  execute(input: Record<string, unknown>): ToolResult
  /** The loaded schemas, in the order they were loaded: a load appends, nothing reorders or leaves. */
  getLoadedSchemas(): ToolSchema[]
  /** Names of the loaded tools in load order, including ones whose schema is not listed yet. */
  loadedNames(): string[]
  /** Register additional tool schemas into the searchable index. */
  addSchemas(schemas: ToolSchema[]): void
  /** Load the tools a user message asks for (BM25 over names and descriptions). Returns the new ones. */
  loadFor(text: string): string[]
}

export function createToolSearchRegistry(
  /** Initial deferred schemas — not sent on the wire, but searchable. */
  deferredSchemas: ToolSchema[],
  /** Tools the session loaded before (persisted), in load order. */
  loaded: string[] = []
): ToolSearchRegistry {
  const entries: ToolEntry[] = []
  const loadedNames: string[] = []
  let bm25: { index: Bm25Index; size: number } | undefined

  function load(names: string[]): string[] {
    const added = names.filter((name, i) => !loadedNames.includes(name) && names.indexOf(name) === i)
    loadedNames.push(...added)
    return added
  }
  load(loaded)

  function addSchemas(schemas: ToolSchema[]): void {
    for (const schema of schemas) {
      // Avoid duplicates
      if (entries.some((e) => e.schema.function.name === schema.function.name)) continue
      entries.push({
        schema,
        searchText: buildSearchText(schema),
        category: categorize(schema)
      })
    }
  }

  // Initialize with the deferred schemas
  addSchemas(deferredSchemas)

  function search(query: string, maxResults: number): ToolEntry[] {
    const q = query.toLowerCase().trim()
    if (!q) return entries.slice(0, maxResults)

    // Terms of one or two letters ("a", "to") sit inside nearly every tool's text: they pick nothing.
    const terms = q.split(/\s+/).filter((t) => t.length >= 3)
    const keyTerms = terms.filter((t) => !STOP_WORDS.has(t))

    // Phase 1: exact category match via keyword mapping
    const matchedCategories = new Set<string>()
    for (const [cat, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
      if (
        keywords.some(
          (kw) => (kw.includes(' ') && q.includes(kw)) || keyTerms.some((t) => t.includes(kw) || kw.includes(t))
        )
      ) {
        matchedCategories.add(cat)
      }
    }

    // Score each entry
    const scored = entries.map((entry) => {
      let score = 0

      // Category match — strong signal
      if (matchedCategories.has(entry.category)) score += 10

      // Term matches in search text
      for (const term of terms) {
        if (entry.searchText.includes(term)) score += 3
        // Partial match on tool name
        if (entry.schema.function.name.toLowerCase().includes(term)) score += 5
      }

      return { entry, score }
    })

    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults)
      .map((s) => s.entry)
  }

  function execute(input: Record<string, unknown>): ToolResult {
    const query = typeof input.query === 'string' ? input.query : ''
    if (!query.trim()) {
      return { content: '', error: 'query is required — describe what tools you need.' }
    }

    const maxResults = typeof input.max_results === 'number' ? Math.min(input.max_results, 20) : 10
    const matches = search(query, maxResults)

    if (matches.length === 0) {
      return {
        content:
          `No tools matched "${query}". Available categories: ` +
          Object.keys(CATEGORY_KEYWORDS).join(', ') +
          '.\nTry a broader query.'
      }
    }

    load(matches.map((m) => m.schema.function.name))

    // Format the response — return the schemas so the model knows how to call them
    const toolSummaries = matches.map((m) => {
      const fn = m.schema.function
      const params = fn.parameters as Record<string, unknown> | undefined
      const propKeys =
        params?.properties && typeof params.properties === 'object' ? Object.keys(params.properties as object) : []
      const required = Array.isArray(params?.required) ? (params.required as string[]) : []

      return [
        `## ${fn.name}`,
        fn.description ?? '',
        propKeys.length > 0
          ? `Parameters: ${propKeys.map((k) => (required.includes(k) ? `${k} (required)` : k)).join(', ')}`
          : 'No parameters.'
      ].join('\n')
    })

    return {
      content:
        `Found ${matches.length} tool(s). These tools are now available for use:\n\n` + toolSummaries.join('\n\n')
    }
  }

  function loadFor(text: string): string[] {
    if (!bm25 || bm25.size !== entries.length) {
      // A tool's own name words count three times: they say what it does most exactly. Its
      // server's name counts once (every tool of a server carries it).
      const docs = entries.map((e) => {
        const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(e.schema.function.name) ?? ['', '', e.schema.function.name]
        const name = tokenize(tool)
        return [...tokenize(server), ...name, ...name, ...name, ...tokenize(e.schema.function.description ?? '')]
      })
      bm25 = { index: createBm25Index(docs), size: entries.length }
    }
    const ranked = bm25.index
      .score(LIST_QUESTION.test(text) ? `${text} list` : text)
      .map((s, i) => ({ name: entries[i].schema.function.name, score: s.score, rank: s.score * s.coverage }))
    const best = Math.max(0, ...ranked.map((r) => r.rank))
    const picked = ranked
      .filter((r) => r.score >= TURN_LOAD_MIN_SCORE && r.rank >= best * TURN_LOAD_MIN_SHARE)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, TURN_LOAD_MAX)
    return load(picked.map((s) => s.name))
  }

  return {
    execute,
    getLoadedSchemas: () =>
      loadedNames.flatMap((name) => entries.find((e) => e.schema.function.name === name)?.schema ?? []),
    loadedNames: () => [...loadedNames],
    addSchemas,
    loadFor
  }
}
