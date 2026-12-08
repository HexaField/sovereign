// public/sw.js runs as a plain script in the service worker scope, so it is
// run here in a VM with the scope's `self`, and its push listener is called.

import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf-8')

function loadWorker() {
  const listeners = new Map<string, (event: unknown) => void>()
  const showNotification = vi.fn(async (_title: string, _options: Record<string, unknown>) => {})
  runInNewContext(source, {
    self: {
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      registration: { showNotification }
    }
  })
  const push = (data: unknown) => listeners.get('push')!({ data: { json: () => data }, waitUntil: () => {} })
  return { push, showNotification }
}

describe('service worker push', () => {
  it("shows an agent's notification, linked to its thread", () => {
    const { push, showNotification } = loadWorker()

    push({ type: 'notification', title: 'Build done', body: 'All green.', tag: 'notification-n1', threadId: 't1' })

    expect(showNotification).toHaveBeenCalledOnce()
    const [title, options] = showNotification.mock.calls[0]
    expect(title).toBe('Build done')
    expect(options).toMatchObject({ body: 'All green.', tag: 'notification-n1' })
    expect((options.data as { threadId: string }).threadId).toBe('t1')
  })

  it('gives a notification with no body no turn text', () => {
    const { push, showNotification } = loadWorker()

    push({ type: 'notification', title: 'Build done', body: '', tag: 'notification-n2' })
    push({ type: 'thread.turn', title: 'Planning', body: '', threadId: 't1' })

    expect(showNotification.mock.calls.map(([, options]) => options.body)).toEqual(['', 'Agent finished a turn.'])
  })
})
