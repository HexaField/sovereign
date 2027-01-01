import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { webFetch } from './web-fetch.js'

describe('WebFetch', () => {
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
    const bigBody = 'x'.repeat(30_000)
    fetchSpy.mockResolvedValue(
      new Response(bigBody, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' } })
    )
    const result = await webFetch({ url: 'https://example.com' })
    expect(result.error).toBeUndefined()
    expect(result.content.length).toBeLessThan(25_000)
    expect(result.content).toContain('[truncated')
    expect(result.content).toContain('more chars')
  })

  it('returns the full body when it fits within 20KB', async () => {
    fetchSpy.mockResolvedValue(
      new Response('hello world', { status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } })
    )
    const result = await webFetch({ url: 'https://example.com/small' })
    expect(result.error).toBeUndefined()
    expect(result.content).toContain('hello world')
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
    const result = await webFetch({ url: 'https://example.com/page' })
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
    const result = await webFetch({ url: 'https://example.com/api' })
    expect(result.content).toContain(json)
  })

  it('returns an error when the URL is missing', async () => {
    expect((await webFetch({})).error).toBeTruthy()
  })

  it('returns an error when fetch fails', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'))
    const result = await webFetch({ url: 'https://bad.example.com' })
    expect(result.error).toContain('WebFetch failed')
  })

  it('stops when the turn is aborted', async () => {
    fetchSpy.mockImplementation((_url: string, init: RequestInit) => {
      expect(init.signal?.aborted).toBe(true)
      return Promise.reject(init.signal!.reason)
    })
    const controller = new AbortController()
    controller.abort(new Error('stopped'))
    const result = await webFetch({ url: 'https://example.com' }, controller.signal)
    expect(result.error).toContain('stopped')
  })
})
