import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The browser module talks to `playwright-core`'s `chromium` export. We mock
 * the whole `playwright-core` module so the manager can be unit-tested
 * without a real browser binary.
 */
vi.mock('playwright-core', () => {
  const pages: any[] = []
  const contexts: any[] = []
  const onClose: Array<() => void> = []
  const onCrash: Array<() => void> = []
  /** Browser-level CDP sessions that started a trace. */
  const tracers: any[] = []
  const events = [
    { name: 'thread_name', ph: 'M', pid: 7, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
    {
      name: 'UpdateLayoutTree',
      ph: 'X',
      pid: 7,
      tid: 1,
      ts: 10,
      dur: 5,
      args: { elementCount: 3, beginData: { frame: 'F' } }
    },
    { name: 'thread_name', ph: 'M', pid: 8, tid: 1, ts: 0, args: { name: 'CrRendererMain' } },
    {
      name: 'FunctionCall',
      ph: 'X',
      pid: 8,
      tid: 1,
      ts: 10,
      dur: 5,
      args: { data: { url: 'https://other-session.example' } }
    }
  ]
  const browserCdp = () => {
    let complete: ((e: unknown) => void) | undefined
    const session = {
      send: vi.fn(async (method: string) => {
        if (method === 'SystemInfo.getInfo') {
          return {
            gpu: { featureStatus: { gpu_compositing: 'disabled_software', rasterization: 'disabled_software' } }
          }
        }
        if (method === 'Tracing.start') tracers.push(session)
        if (method === 'Tracing.end') complete?.({ stream: 's', dataLossOccurred: false })
        if (method === 'IO.read') return { data: JSON.stringify({ traceEvents: events }), eof: true }
        return {}
      }),
      once: vi.fn((_event: string, handler: (e: unknown) => void) => {
        complete = handler
      }),
      detach: vi.fn(async () => {})
    }
    return session
  }
  const pageCdp = {
    send: vi.fn(async (method: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F' } } }
      return { metrics: [] }
    })
  }
  const fakePage = {
    _url: 'about:blank',
    _title: 'Fake',
    goto: vi.fn(async function (this: any, url: string) {
      this._url = url
      this._title = url.replace(/^https?:\/\//, '').split('/')[0]
    }),
    url: function (this: any) {
      return this._url
    },
    title: vi.fn(async function (this: any) {
      return this._title
    }),
    evaluate: vi.fn(async (fn: any) => {
      // Playwright runs the function inside the browser; in tests we don't
      // have a DOM. Return canned values that match what the manager expects.
      if (typeof fn === 'string') return `evaluated:${fn.slice(0, 20)}`
      // For snapshot's element walker: pretend there's one fake button.
      return [{ tag: 'button', role: 'button', name: 'Fake', selector: '[data-sov-ref="1"]' }]
    }),
    locator: vi.fn((selector: string) => ({
      first: () => ({
        click: vi.fn(async () => {}),
        dblclick: vi.fn(async () => {}),
        type: vi.fn(async () => {}),
        fill: vi.fn(async () => {}),
        press: vi.fn(async () => {}),
        hover: vi.fn(async () => {}),
        textContent: vi.fn(async () => `text from ${selector}`),
        screenshot: vi.fn(async () => Buffer.from('PNG', 'utf-8')),
        evaluate: vi.fn(async () => undefined)
      })
    })),
    mouse: { click: vi.fn(async () => {}), wheel: vi.fn(async () => {}) },
    keyboard: { press: vi.fn(async () => {}) },
    waitForSelector: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async () => {}),
    waitForTimeout: vi.fn(async () => {}),
    screenshot: vi.fn(async () => Buffer.from('PNG', 'utf-8')),
    viewportSize: () => ({ width: 1280, height: 800 }),
    on: (event: string, handler: () => void) => {
      if (event === 'close') onClose.push(handler)
      if (event === 'crash') onCrash.push(handler)
    }
  }
  const fakeContext = {
    newPage: vi.fn(async () => {
      const p = { ...fakePage, _url: 'about:blank', _title: 'Fake' }
      pages.push(p)
      return p
    }),
    close: vi.fn(async () => {}),
    newCDPSession: vi.fn(async () => pageCdp)
  }
  const fakeBrowser = {
    version: () => '1.2.3',
    newBrowserCDPSession: vi.fn(async () => browserCdp()),
    isConnected: vi.fn(() => true),
    newContext: vi.fn(async () => {
      contexts.push(fakeContext)
      return fakeContext
    }),
    close: vi.fn(async () => {}),
    on: vi.fn()
  }
  return {
    chromium: {
      launch: vi.fn(async () => fakeBrowser),
      // Any file that exists: the service only checks that the browser is installed.
      executablePath: vi.fn(() => process.execPath)
    },
    __testHandles: { pages, contexts, onClose, onCrash, tracers, fakePage, fakeBrowser, fakeContext }
  }
})

import * as playwright from 'playwright-core'
import { createBrowserService } from './browser.js'

const { fakePage, fakeContext, onClose, onCrash, tracers } = (playwright as any).__testHandles

const hang = () => new Promise<never>(() => {})

describe('browser service', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sov-browser-'))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('open returns a stable sessionId + url + summary', async () => {
    const service = createBrowserService(dataDir)
    const out = await service.open({ url: 'https://example.com' })
    expect(out.sessionId).toBeTruthy()
    expect(out.url).toBe('https://example.com')
    expect(typeof out.summary).toBe('string')
  })

  it('open with sessionId reuses the existing session and re-navigates', async () => {
    const service = createBrowserService(dataDir)
    const a = await service.open({ url: 'https://example.com' })
    const b = await service.open({ url: 'https://other.example.com', sessionId: a.sessionId })
    expect(b.sessionId).toBe(a.sessionId)
    expect(b.url).toBe('https://other.example.com')
  })

  it('act navigate updates url + title', async () => {
    const service = createBrowserService(dataDir)
    const { sessionId } = await service.open({ url: 'https://example.com' })
    const r = await service.act(sessionId, { kind: 'navigate', url: 'https://news.example.com' })
    expect(r.url).toBe('https://news.example.com')
    expect(r.message).toMatch(/navigated/)
  })

  it('act screenshot returns base64 image content', async () => {
    const service = createBrowserService(dataDir)
    const { sessionId } = await service.open({ url: 'https://example.com' })
    const r = await service.act(sessionId, { kind: 'screenshot' })
    expect(r.imageBase64).toBeTruthy()
    expect(r.imageMime).toBe('image/png')
  })

  it('act snapshot returns an aria-style text summary', async () => {
    const service = createBrowserService(dataDir)
    const { sessionId } = await service.open({ url: 'https://example.com' })
    const r = await service.act(sessionId, { kind: 'snapshot' })
    expect(r.text).toBeDefined()
    expect(r.summary).toBe(r.text)
  })

  it('act click without ref or selector or coords throws informative error', async () => {
    const service = createBrowserService(dataDir)
    const { sessionId } = await service.open({ url: 'https://example.com' })
    await expect(service.act(sessionId, { kind: 'click' } as any)).rejects.toThrow(/ref/)
  })

  it('act on an unknown sessionId throws', async () => {
    const service = createBrowserService(dataDir)
    await expect(service.act('nope', { kind: 'navigate', url: 'https://x.com' })).rejects.toThrow(/not open/)
  })

  it('list returns open sessions; close removes them', async () => {
    const service = createBrowserService(dataDir)
    const { sessionId } = await service.open({ url: 'https://example.com' })
    expect(service.list().map((s) => s.sessionId)).toContain(sessionId)
    await service.close(sessionId)
    expect(service.list().map((s) => s.sessionId)).not.toContain(sessionId)
  })

  it('respects the maxSessions cap', async () => {
    const service = createBrowserService(dataDir, { maxSessions: 1 })
    await service.open({ url: 'https://a.com' })
    await expect(service.open({ url: 'https://b.com' })).rejects.toThrow(/max 1/)
  })
})

describe('browser service: no leaked sessions', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sov-browser-'))
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(dataDir, { recursive: true, force: true })
  })

  it.each([
    ['newPage', fakeContext.newPage],
    ['goto', fakePage.goto],
    ['title', fakePage.title],
    ['snapshot', fakePage.evaluate]
  ])('a failing %s closes the context, leaves no session and frees the slot', async (_step, mock: any) => {
    const service = createBrowserService(dataDir, { maxSessions: 1 })
    mock.mockRejectedValueOnce(new Error('boom'))
    await expect(service.open({ url: 'https://a.example.com' })).rejects.toThrow('boom')
    expect(fakeContext.close).toHaveBeenCalledTimes(1)
    expect(service.list()).toEqual([])
    await expect(service.open({ url: 'https://b.example.com' })).resolves.toBeTruthy()
    await service.dispose()
  })

  it('an open that the caller cancels closes the context and registers nothing', async () => {
    const service = createBrowserService(dataDir, { maxSessions: 1 })
    fakePage.goto.mockImplementationOnce(hang)
    const caller = new AbortController()
    const opening = service.open({ url: 'https://slow.example.com', signal: caller.signal })
    await vi.waitFor(() => expect(fakePage.goto).toHaveBeenCalled())
    caller.abort(new Error('caller gave up'))
    await expect(opening).rejects.toThrow('caller gave up')
    expect(fakeContext.close).toHaveBeenCalled()
    expect(service.list()).toEqual([])
    await expect(service.open({ url: 'https://b.example.com' })).resolves.toBeTruthy()
    await service.dispose()
  })

  it('an open that hangs ends at the open deadline', async () => {
    const service = createBrowserService(dataDir, { maxSessions: 1, openTimeoutMs: 50 })
    fakePage.title.mockImplementationOnce(hang)
    await expect(service.open({ url: 'https://hung.example.com' })).rejects.toThrow(/timed out|timeout/i)
    expect(fakeContext.close).toHaveBeenCalled()
    expect(service.list()).toEqual([])
    await service.dispose()
  })

  it('counts an open in flight against the cap', async () => {
    const service = createBrowserService(dataDir, { maxSessions: 1 })
    const first = service.open({ url: 'https://a.example.com' })
    await expect(service.open({ url: 'https://b.example.com' })).rejects.toThrow(/max 1/)
    await first
    await service.dispose()
  })

  it('concurrent first opens launch one browser', async () => {
    const service = createBrowserService(dataDir)
    await Promise.all([service.open({ url: 'https://a.example.com' }), service.open({ url: 'https://b.example.com' })])
    expect(playwright.chromium.launch).toHaveBeenCalledTimes(1)
    await service.dispose()
  })

  it('closes a session that nobody uses for the idle limit, and keeps a used one', async () => {
    vi.useFakeTimers()
    const service = createBrowserService(dataDir)
    const idle = await service.open({ url: 'https://idle.example.com' })
    const used = await service.open({ url: 'https://used.example.com' })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await service.act(used.sessionId, { kind: 'snapshot' })
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect(service.list().map((s) => s.sessionId)).toEqual([used.sessionId])
    await expect(service.act(idle.sessionId, { kind: 'snapshot' })).rejects.toThrow(/not open/)
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(service.list()).toEqual([])
    await service.dispose()
  })

  it('the cap clears by itself after the idle limit', async () => {
    vi.useFakeTimers()
    const service = createBrowserService(dataDir, { maxSessions: 1, idleTimeoutMs: 1000 })
    await service.open({ url: 'https://a.example.com' })
    await expect(service.open({ url: 'https://b.example.com' })).rejects.toThrow(/max 1/)
    await vi.advanceTimersByTimeAsync(2000)
    await expect(service.open({ url: 'https://b.example.com' })).resolves.toBeTruthy()
    await service.dispose()
  })

  it('the cap error names the open sessions, without query strings', async () => {
    const service = createBrowserService(dataDir, { maxSessions: 1 })
    const { sessionId } = await service.open({ url: 'https://a.example.com/page?token=secret' })
    const error = await service.open({ url: 'https://b.example.com' }).catch((e: Error) => e)
    const message = (error as Error).message
    expect(message).toContain(sessionId)
    expect(message).toContain('https://a.example.com/page')
    expect(message).not.toContain('secret')
    await service.dispose()
  })
})

describe('browser service: environment and launch', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sov-browser-'))
    vi.clearAllMocks()
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('launches one browser for each (headed, gpu) pair, with the GPU flags only on request', async () => {
    const service = createBrowserService(dataDir)
    const soft = await service.open({ url: 'https://a.example.com' })
    const gpu = await service.open({ url: 'https://b.example.com', gpu: true, deviceScaleFactor: 2 })
    await service.open({ url: 'https://c.example.com', gpu: true })
    const launches = vi.mocked(playwright.chromium.launch).mock.calls.map((c) => c[0] as any)
    expect(launches.map((l) => l.channel)).toEqual(['chromium', 'chromium'])
    expect(launches.every((l) => !('executablePath' in l))).toBe(true)
    expect(launches[0].args).not.toContain('--use-angle=gl-egl')
    expect(launches[1].args).toEqual(expect.arrayContaining(['--ignore-gpu-blocklist', '--use-angle=gl-egl']))
    expect(soft.environment).toMatchObject({ version: '1.2.3', hardware: false })
    expect(soft.message).toBeUndefined()
    expect(gpu.message).toMatch(/renders in software/)
    const again = await service.open({ url: 'https://a.example.com', sessionId: soft.sessionId, gpu: true })
    expect(again.message).toMatch(/did not change/)
    await service.dispose()
  })

  it('names the install command when Chromium is missing', async () => {
    vi.mocked(playwright.chromium.executablePath).mockReturnValue('/nonexistent/chrome')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const service = createBrowserService(dataDir)
    const missing = /npx playwright@\d+\.\d+\.\d+ install chromium/
    await expect(service.open({ url: 'https://a.example.com' })).rejects.toThrow(missing)
    await expect(service.printPdf('<p>x</p>')).rejects.toThrow(missing)
    expect(playwright.chromium.launch).not.toHaveBeenCalled()
    await service.dispose()
    vi.mocked(playwright.chromium.executablePath).mockReturnValue(process.execPath)
    vi.restoreAllMocks()
  })
})

describe('browser service: a trace never outlives its session or caller', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sov-browser-'))
    vi.clearAllMocks()
    tracers.length = 0
    onClose.length = 0
    onCrash.length = 0
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(dataDir, { recursive: true, force: true })
  })

  type Service = ReturnType<typeof createBrowserService>

  async function tracing(config = {}) {
    const service = createBrowserService(dataDir, config)
    const { sessionId } = await service.open({ url: 'https://a.example.com' })
    await service.act(sessionId, { kind: 'trace', op: 'start' })
    return { service, sessionId, tracer: tracers[0] }
  }

  it.each([
    ['close', (service: Service, id: string) => service.close(id)],
    ['dispose', (service: Service) => service.dispose()],
    ['page close', async () => onClose.forEach((handler: () => void) => handler())],
    ['page crash', async () => onCrash.forEach((handler: () => void) => handler())]
  ])('%s stops the trace', async (_name, end) => {
    const { service, sessionId, tracer } = await tracing()
    expect(tracer.detach).not.toHaveBeenCalled()
    await end(service, sessionId)
    expect(tracer.detach).toHaveBeenCalled()
    await service.dispose()
  })

  it('after a crash the stop says why, and a new trace can start', async () => {
    const { service, sessionId } = await tracing()
    onCrash.forEach((handler: () => void) => handler())
    await expect(service.act(sessionId, { kind: 'trace', op: 'stop' })).rejects.toThrow(/page crashed/)
    await expect(service.act(sessionId, { kind: 'trace', op: 'start' })).resolves.toBeTruthy()
    await service.dispose()
  })

  it('the idle sweep stops the trace', async () => {
    vi.useFakeTimers()
    const { service, tracer } = await tracing({ idleTimeoutMs: 1000 })
    await vi.advanceTimersByTimeAsync(3000)
    expect(tracer.detach).toHaveBeenCalled()
    expect(service.list()).toEqual([])
    await service.dispose()
  })

  it('a cancelled act stops the trace', async () => {
    const { service, sessionId, tracer } = await tracing()
    fakePage.waitForTimeout.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 20)))
    const caller = new AbortController()
    const waiting = service.act(sessionId, { kind: 'wait', timeMs: 20 }, { signal: caller.signal })
    caller.abort(new Error('caller gave up'))
    expect(tracer.detach).toHaveBeenCalled()
    await waiting
    await expect(service.act(sessionId, { kind: 'trace', op: 'stop' })).rejects.toThrow(/cancelled/)
    await service.dispose()
  })

  it('a start that fails stops the trace and frees the browser for the next one', async () => {
    const service = createBrowserService(dataDir)
    const { sessionId } = await service.open({ url: 'https://a.example.com' })
    fakePage.evaluate.mockRejectedValueOnce(new Error('mark failed'))
    await expect(service.act(sessionId, { kind: 'trace', op: 'start' })).rejects.toThrow('mark failed')
    expect(tracers[0].detach).toHaveBeenCalled()
    await expect(service.act(sessionId, { kind: 'trace', op: 'start' })).resolves.toBeTruthy()
    await service.dispose()
  })

  it('allows one trace in each browser, and names the session that holds it', async () => {
    const { service, sessionId } = await tracing()
    const other = await service.open({ url: 'https://b.example.com' })
    await expect(service.act(other.sessionId, { kind: 'trace', op: 'start' })).rejects.toThrow(sessionId)
    await expect(service.act(sessionId, { kind: 'trace', op: 'start' })).rejects.toThrow(/already/)
    await service.act(sessionId, { kind: 'trace', op: 'stop' })
    await expect(service.act(other.sessionId, { kind: 'trace', op: 'start' })).resolves.toBeTruthy()
    await service.dispose()
  })

  it('stop saves only the events of its own page', async () => {
    const { service, sessionId, tracer } = await tracing()
    const result = await service.act(sessionId, { kind: 'trace', op: 'stop' })
    expect(tracer.detach).toHaveBeenCalled()
    const summary = JSON.parse(result.text!)
    expect(summary.interactions[0]).toMatchObject({ name: 'all', styleRecalcs: 1, maxElementsPerRecalc: 3 })
    expect(summary.conditions).toEqual({ viewport: '1280x800', deviceScaleFactor: 1, cpuRate: 1 })
    expect(readFileSync(summary.tracePath, 'utf8')).not.toContain('other-session')
    await service.dispose()
  })

  it('rejects unknown ops, and mark or stop without a trace', async () => {
    const service = createBrowserService(dataDir)
    const { sessionId } = await service.open({ url: 'https://a.example.com' })
    const act = (action: unknown) => service.act(sessionId, action as any)
    await expect(act({ kind: 'trace', op: 'pause' })).rejects.toThrow(/`op`/)
    await expect(act({ kind: 'trace', op: 'start', level: 'all' })).rejects.toThrow(/`level`/)
    await expect(act({ kind: 'trace', op: 'mark', name: 'x' })).rejects.toThrow(/no running trace/)
    await expect(act({ kind: 'trace', op: 'stop' })).rejects.toThrow(/no running trace/)
    await expect(act({ kind: 'metrics', op: 'stop' })).rejects.toThrow(/`op`/)
    await expect(act({ kind: 'metrics', op: 'read' })).rejects.toThrow(/'start' first/)
    await service.dispose()
  })
})
