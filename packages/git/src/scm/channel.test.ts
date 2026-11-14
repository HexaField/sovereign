import fs from 'node:fs'
import path from 'node:path'
import type { BusEvent, BusHandler, WsChannelOptions, WsMessage } from '@sovereign/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerScmChannel, type ScmChannel, type ScmChannelHub } from './channel.js'
import { createScmService, type ScmService } from './service.js'
import { checkoutIdOf } from './types.js'
import { commitAll, g, initRepo, tempDir, write } from './test-repos.js'

interface Push {
  msg: WsMessage
  scope?: Record<string, string>
}

/** The hub's channel surface, recording what the channel broadcasts. */
function recordingHub() {
  let options: WsChannelOptions | undefined
  const pushes: Push[] = []
  const hub: ScmChannelHub = {
    registerChannel(name, opts) {
      expect(name).toBe('scm')
      options = opts
    },
    broadcastToChannel(channel, msg, scope) {
      expect(channel).toBe('scm')
      pushes.push({ msg, scope })
    }
  }
  return {
    hub,
    pushes,
    subscribe: (device: string, scope: string) => options!.onSubscribe!(device, { scope }),
    unsubscribe: (device: string) => options!.onUnsubscribe!(device),
    disconnect: (device: string) => options!.onDisconnect!(device)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await sleep(20)
  }
}

let root: string
let repo: string
let other: string
let threads: Record<string, string[]>
let scm: ScmService
let channel: ScmChannel | undefined

beforeEach(() => {
  root = tempDir()
  repo = initRepo(path.join(root, 'app'))
  other = initRepo(path.join(root, 'other'))
  threads = { t1: [repo], t2: [repo, other] }
  scm = createScmService({ threadRepos: (id) => threads[id], orgProjects: () => undefined, roots: () => [root] })
})

afterEach(() => {
  channel?.stop()
  channel = undefined
  fs.rmSync(root, { recursive: true, force: true })
})

describe('scm channel', () => {
  it('pushes once per burst of file writes and once per commit, only for the subscribed scope', async () => {
    const h = recordingHub()
    channel = registerScmChannel({ ws: h.hub, scm })
    h.subscribe('d1', 'thread:t1')
    await channel.idle()
    expect(channel.watchedCount()).toBe(1)
    await sleep(100) // the work-tree watcher's initial walk

    for (let i = 0; i < 5; i++) write(repo, `burst-${i}.txt`, `${i}\n`)
    await until(() => h.pushes.length > 0)
    await sleep(700)
    expect(h.pushes).toEqual([
      {
        msg: { type: 'scm.changed', scope: 'thread:t1', checkouts: [checkoutIdOf(repo)] },
        scope: { scope: 'thread:t1' }
      }
    ])

    h.pushes.length = 0
    commitAll(repo, 'burst')
    await until(() => h.pushes.length > 0)
    await sleep(700)
    expect(h.pushes).toHaveLength(1)
    expect(h.pushes[0].msg).toMatchObject({ type: 'scm.changed', scope: 'thread:t1', checkouts: [checkoutIdOf(repo)] })

    // A stage alone (git dir only) pushes too.
    h.pushes.length = 0
    write(repo, 'a.txt', 'staged\n')
    await until(() => h.pushes.length > 0)
    await sleep(400)
    h.pushes.length = 0
    g(repo, 'add', 'a.txt')
    await until(() => h.pushes.length > 0)
    expect(h.pushes[0].msg.checkouts).toEqual([checkoutIdOf(repo)])
  })

  it('invalidates the cached status on a change, so the next read sees it', async () => {
    const h = recordingHub()
    channel = registerScmChannel({ ws: h.hub, scm })
    h.subscribe('d1', 'thread:t1')
    await channel.idle()
    await sleep(100)
    expect((await scm.status('thread:t1')).checkouts[0].counts.untracked).toBe(0)
    write(repo, 'new.txt', 'n\n')
    await until(() => h.pushes.length > 0)
    expect((await scm.status('thread:t1')).checkouts[0].counts.untracked).toBe(1)
  })

  it('pushes to each scope a changed checkout belongs to, and stops watching when the last subscriber leaves', async () => {
    const h = recordingHub()
    channel = registerScmChannel({ ws: h.hub, scm })
    h.subscribe('d1', 'thread:t1')
    h.subscribe('d2', 'thread:t2')
    h.subscribe('d3', 'thread:t2')
    await channel.idle()
    expect(channel.watchedCount()).toBe(2)
    await sleep(100)

    write(repo, 'x.txt', 'x\n')
    await until(() => h.pushes.length >= 2)
    await sleep(300)
    expect(h.pushes.map((p) => p.msg.scope).sort()).toEqual(['thread:t1', 'thread:t2'])

    h.unsubscribe('d1')
    expect(channel.watchedCount()).toBe(2) // t2 still holds both
    expect(channel.scopes()).toEqual(['thread:t2'])
    h.disconnect('d2')
    expect(channel.watchedCount()).toBe(2) // d3 still subscribes t2
    h.disconnect('d3')
    expect(channel.watchedCount()).toBe(0)
    expect(channel.scopes()).toEqual([])

    h.pushes.length = 0
    write(repo, 'y.txt', 'y\n')
    await sleep(500)
    expect(h.pushes).toEqual([])
  })

  it('ignores a subscription without a valid scope', async () => {
    const h = recordingHub()
    channel = registerScmChannel({ ws: h.hub, scm })
    h.subscribe('d1', 'repo:x')
    h.subscribe('d1', 'thread:unknown')
    await channel.idle()
    expect(channel.watchedCount()).toBe(0)
  })

  it('takes work-tree changes from the shared watcher bus for a checkout under a covered root', async () => {
    const handlers = new Map<string, BusHandler[]>()
    const bus = {
      on(pattern: string, handler: BusHandler) {
        handlers.set(pattern, [...(handlers.get(pattern) ?? []), handler])
        return () => {}
      }
    }
    const emit = (type: string, fullPath: string) => {
      const e: BusEvent = { type, timestamp: '', source: 'files', payload: { fullPath } }
      for (const h of handlers.get(type) ?? []) void h(e)
    }
    let ownWatchers = 0
    const h = recordingHub()
    channel = registerScmChannel({
      ws: h.hub,
      scm,
      bus,
      coveredRoots: [root],
      watchWorkTree: () => {
        ownWatchers++
        return { stop() {} }
      }
    })
    h.subscribe('d1', 'thread:t1')
    await channel.idle()
    expect(ownWatchers).toBe(0)

    emit('file.changed', path.join(other, 'f.txt')) // not in the scope
    await sleep(300)
    expect(h.pushes).toEqual([])

    emit('file.changed', path.join(repo, 'f.txt'))
    emit('file.deleted', path.join(repo, 'g.txt'))
    await until(() => h.pushes.length > 0)
    await sleep(300)
    expect(h.pushes).toHaveLength(1)
    expect(h.pushes[0].msg).toMatchObject({ scope: 'thread:t1', checkouts: [checkoutIdOf(repo)] })
  })

  it('pushes when a rescan finds the scope gained a checkout', async () => {
    const h = recordingHub()
    channel = registerScmChannel({ ws: h.hub, scm, rescanMs: 100 })
    h.subscribe('d1', 'thread:t1')
    await channel.idle()
    threads.t1 = [repo, other]
    await until(() => h.pushes.length > 0)
    expect(h.pushes[0].msg).toMatchObject({ scope: 'thread:t1', checkouts: [checkoutIdOf(other)] })
    expect(channel.watchedCount()).toBe(2)
  })
})
