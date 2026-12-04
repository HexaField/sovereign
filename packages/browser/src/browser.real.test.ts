// The leak paths against a real Chromium. The fakes in browser.test.ts cannot
// show that closing a context ends a call stuck on a busy page.
import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserService } from './browser.js'

const executablePath = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].find((p) => p && existsSync(p))

describe.skipIf(!executablePath)('browser service with a real browser', () => {
  it('a page that never answers fails the open and frees the slot', async () => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html')
      // The loop starts in DOMContentLoaded, so goto returns and title() hangs.
      res.end(
        req.url === '/busy'
          ? '<script>addEventListener("DOMContentLoaded", () => { for (;;) {} })</script>'
          : '<title>ok</title><button>Go</button>'
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const dataDir = mkdtempSync(join(tmpdir(), 'sov-browser-real-'))
    const service = createBrowserService(dataDir, { executablePath, maxSessions: 1, openTimeoutMs: 5000 })
    try {
      await expect(service.open({ url: `${origin}/busy` })).rejects.toThrow(/timeout|timed out/i)
      expect(service.list()).toEqual([])
      const next = await service.open({ url: `${origin}/ok` })
      expect(next.title).toBe('ok')
    } finally {
      await service.dispose()
      server.closeAllConnections()
      server.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 30_000)
})
