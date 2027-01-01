import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createSovereignToolExecutor } from './sovereign.js'
import type { SovereignToolsDeps } from './sovereign.js'

// ── Minimal mock deps ─────────────────────────────────────────────────────
// WebFetch doesn't use any deps — only needs the executor to be instantiated.

function makeDeps(): SovereignToolsDeps {
  return {
    sessionKey: 'test-session',
    cron: {
      createUserMessageCron: vi.fn().mockResolvedValue({ id: 'cron-1', schedule: '* * * * *' }),
      list: vi.fn().mockResolvedValue([]),
      remove: vi.fn().mockResolvedValue(undefined)
    },
    sessions: {
      list: vi.fn().mockResolvedValue([]),
      send: vi.fn().mockResolvedValue(undefined),
      history: vi.fn().mockResolvedValue([])
    },
    agents: {
      list: vi.fn().mockResolvedValue([]),
      spawn: vi.fn().mockResolvedValue({ sessionKey: 'child' })
    },
    notifications: {
      send: vi.fn().mockReturnValue({ id: 'notif-1' })
    },
    planning: {
      createIssue: vi.fn(),
      updateIssue: vi.fn()
    },
    orgs: {
      list: vi.fn().mockResolvedValue([]),
      getMembers: vi.fn().mockResolvedValue([])
    },
    meetings: {
      getMeetings: vi.fn().mockResolvedValue([]),
      getMeetingTranscript: vi.fn().mockResolvedValue({ transcript: '' })
    }
  } as unknown as SovereignToolsDeps
}

describe('sovereign tools: WebFetch body truncation', () => {
  let originalFetch: typeof globalThis.fetch
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    originalFetch = globalThis.fetch
    fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('truncates response bodies larger than 20KB', async () => {
    const bigBody = 'x'.repeat(30_000) // 30KB — exceeds the 20KB cap
    fetchSpy.mockResolvedValue(
      new Response(bigBody, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' } })
    )

    const execute = createSovereignToolExecutor(makeDeps())
    const result = await execute('WebFetch', { url: 'https://example.com' })

    expect(result.error).toBeUndefined()
    // Content must be capped at 20KB + truncation notice
    expect(result.content.length).toBeLessThan(25_000) // well under 30KB
    expect(result.content).toContain('[truncated')
    expect(result.content).toContain('more chars')
  })

  it('returns the full body when it fits within 20KB', async () => {
    const smallBody = 'hello world'
    fetchSpy.mockResolvedValue(
      new Response(smallBody, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } })
    )

    const execute = createSovereignToolExecutor(makeDeps())
    const result = await execute('WebFetch', { url: 'https://example.com/small' })

    expect(result.error).toBeUndefined()
    expect(result.content).toContain(smallBody)
    expect(result.content).not.toContain('[truncated')
  })

  it('converts an HTML page to text before the cap', async () => {
    const page =
      '<!DOCTYPE html><html><head><title>T</title><style>body{color:red}</style>' +
      `<script>${'var junk = 1;'.repeat(3000)}</script></head>` +
      '<body><h1>Title</h1><p>Hello <b>world</b> &amp; friends&nbsp;&#8212; &lt;ok&gt;</p>' +
      '<ul><li>one</li><li>two</li></ul><!-- hidden --></body></html>'
    fetchSpy.mockResolvedValue(
      new Response(page, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html; charset=utf-8' } })
    )
    const execute = createSovereignToolExecutor(makeDeps())
    const result = await execute('WebFetch', { url: 'https://example.com/page' })
    expect(result.content).toContain('Hello world & friends — <ok>')
    expect(result.content).toMatch(/Title\n/)
    expect(result.content).toMatch(/one\n+two/)
    expect(result.content).not.toContain('junk')
    expect(result.content).not.toContain('color:red')
    expect(result.content).not.toContain('<b>')
    expect(result.content).not.toContain('hidden')
    expect(result.content).not.toContain('[truncated')
  })

  it('keeps a non-HTML body as it is', async () => {
    const json = '{"a":"<b>x</b>"}'
    fetchSpy.mockResolvedValue(
      new Response(json, { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' } })
    )
    const execute = createSovereignToolExecutor(makeDeps())
    const result = await execute('WebFetch', { url: 'https://example.com/api' })
    expect(result.content).toContain(json)
  })

  it('returns an error when the URL is missing', async () => {
    const execute = createSovereignToolExecutor(makeDeps())
    const result = await execute('WebFetch', {})
    expect(result.error).toBeTruthy()
  })

  it('returns an error when fetch fails', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'))
    const execute = createSovereignToolExecutor(makeDeps())
    const result = await execute('WebFetch', { url: 'https://bad.example.com' })
    expect(result.error).toContain('WebFetch failed')
  })
})

describe('sovereign tools: notifications', () => {
  it('sends with the session that called, so the notification can link its thread', async () => {
    const deps = { ...makeDeps(), currentSessionKey: () => 'local-session' }
    const execute = createSovereignToolExecutor(deps)
    const result = await execute('sovereign_notifications_send', { title: 'Build done', body: 'All green.' })

    expect(result.error).toBeUndefined()
    expect(deps.notifications.send).toHaveBeenCalledWith({
      title: 'Build done',
      body: 'All green.',
      severity: undefined,
      entityId: undefined,
      sessionKey: 'local-session'
    })
  })
})

describe('sovereign_thread_create', () => {
  it('is listed with the other sessions tools and requires a label', async () => {
    const { SOVEREIGN_TOOL_SCHEMAS } = await import('./sovereign.js')
    const schema = SOVEREIGN_TOOL_SCHEMAS.find((s) => s.function.name === 'sovereign_thread_create')
    expect((schema!.function.parameters as any).required).toEqual(['label'])
  })

  it('creates through deps.threads with the caller and returns id, label and membrane', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'n1', label: 'Child', membraneId: 'coasys' })
    const execute = createSovereignToolExecutor({
      ...makeDeps(),
      threads: { create },
      currentSessionKey: () => 'agent:main:thread:t1'
    })
    const result = await execute('sovereign_thread_create', { label: ' Child ', prompt: 'go' })
    expect(create).toHaveBeenCalledWith({ label: 'Child', membrane: undefined, prompt: 'go', calledBy: 't1' })
    expect(JSON.parse(result.content)).toEqual({ id: 'n1', label: 'Child', membrane: 'coasys' })
  })

  it('refuses a missing label', async () => {
    const create = vi.fn()
    const execute = createSovereignToolExecutor({ ...makeDeps(), threads: { create } })
    expect((await execute('sovereign_thread_create', {})).error).toContain('label')
    expect(create).not.toHaveBeenCalled()
  })
})
