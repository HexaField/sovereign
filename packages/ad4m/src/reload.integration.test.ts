// Opt-in integration test against a real AD4M executor: the waker keeps getting
// the new lines of a call record after the client manager reloads the SDK.
//
//   SOVEREIGN_AD4M_IT=1 \
//   SOVEREIGN_AD4M_HOST=http://127.0.0.1:12000 \
//   SOVEREIGN_AD4M_TOKEN_FILE=<data dir>/ad4m-token.json \
//   pnpm exec vitest run packages/ad4m/src/reload.integration.test.ts
//
// It creates its own perspective (sovereign-reload-it-<random>), then removes it.
// Skipped unless SOVEREIGN_AD4M_IT=1 and the executor answers.

import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { EventBus } from '@sovereign/core'
import { createAd4mClientManager } from './client.js'
import { sdk } from './sdk.js'
import { startWaker } from './waker.js'

const enabled = process.env.SOVEREIGN_AD4M_IT === '1'
const host = process.env.SOVEREIGN_AD4M_HOST ?? 'http://127.0.0.1:12000'
const tokenFile = process.env.SOVEREIGN_AD4M_TOKEN_FILE ?? ''

/** The waker skips the agent's own lines, so it must believe another agent wrote the test's. */
const WAKER_DID = 'did:key:reload-it'

describe.runIf(enabled)('AD4M SDK reload (real executor)', () => {
  it('the waker gets a line written after the reload, through the new client', async (ctx) => {
    const manager = createAd4mClientManager({
      host,
      tokenFile,
      createClient: (url, token, module) => {
        const client = new module.Ad4mClient(url, token)
        const me = client.agent.me.bind(client.agent)
        Object.assign(client.agent, { me: async () => ({ ...(await me()), did: WAKER_DID }) })
        return client
      }
    })
    const logged = vi.spyOn(console, 'log')
    const connected = new Promise<boolean>((resolve) => {
      manager.onConnected(() => resolve(true))
      setTimeout(() => resolve(false), 10_000)
    })
    let uuid: string | undefined
    try {
      if (!(await connected)) ctx.skip()
      uuid = (await manager.getClient()!.perspective.add(`sovereign-reload-it-${randomUUID().slice(0, 8)}`)).uuid
      const id = `call-${randomUUID()}`
      const letters = randomUUID()
        .replace(/-/g, '')
        .slice(0, 24)
        .split('')
        .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
        .join('')
      const record = `ad4m://obj/${letters}`

      const write = async (words: string) => {
        const line = `ad4m://obj/${randomUUID()}`
        const perspective = manager.getClient()!.perspective
        const add = (source: string, predicate: string, target: string) =>
          perspective.addLink(uuid!, new (sdk().Link)({ source, predicate, target }))
        await add(line, 'we://text', `literal:string:${encodeURIComponent(words)}`)
        await add(line, 'we://text_source', 'literal:string:spoken')
        await add(record, 'ad4m://has_child', line)
      }

      const heard: string[] = []
      const bus = { emit: vi.fn(), on: vi.fn(() => () => {}) } as unknown as EventBus
      const waker = startWaker(manager, bus, undefined, `reload-it-${randomUUID().slice(0, 8)}`, { debounceMs: 100 })
      waker.watchCall(
        { id, perspective: uuid, record },
        { onLines: (lines) => heard.push(...lines.map((l) => l.text)), onError: (e) => console.warn(e) }
      )
      const openings = () =>
        logged.mock.calls.filter((c) => String(c[0]).includes(`${id}: subscription initialized successfully`)).length
      await vi.waitFor(() => expect(openings()).toBe(1), { timeout: 60_000, interval: 100 })

      await write('before the reload')
      await vi.waitFor(() => expect(heard).toEqual(['before the reload']), { timeout: 30_000, interval: 100 })

      const old = manager.getClient()
      const result = await manager.reload()
      expect(result.did).toBeTruthy()
      expect(manager.getClient()).not.toBe(old)
      await vi.waitFor(() => expect(openings()).toBe(2), { timeout: 60_000, interval: 100 })

      await write('after the reload')
      await vi.waitFor(() => expect(heard).toEqual(['before the reload', 'after the reload']), {
        timeout: 30_000,
        interval: 100
      })
      waker.unwatchCall(id)
    } finally {
      if (uuid) await manager.getClient()!.perspective.remove(uuid)
      manager.close()
    }
  }, 180_000)
})
