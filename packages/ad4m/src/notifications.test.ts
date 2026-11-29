import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createEventBus, type BusEvent } from '@sovereign/core'
import { createNotifications } from '@sovereign/notifications'
import { startNotificationBridge } from './notifications.js'

const dataDir = mkdtempSync(join(tmpdir(), 'sov-ad4m-notif-'))
afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

describe('AD4M notification bridge', () => {
  it('puts a triggered notification in the list once, unsent', () => {
    const bus = createEventBus(dataDir)
    const events: BusEvent[] = []
    bus.on('*', (e) => {
      events.push(e)
    })
    const notifications = createNotifications(bus, dataDir)
    const stop = startNotificationBridge(bus, notifications)
    const triggered = {
      type: 'ad4m.notification.triggered',
      timestamp: new Date().toISOString(),
      source: 'ad4m',
      payload: { notification: { notification: { id: 'a1', appName: 'Chat', description: 'New message' } } }
    }
    bus.emit(triggered)
    bus.emit(triggered)

    expect(notifications.list()).toMatchObject([{ title: 'AD4M: Chat', body: 'New message', read: false }])
    expect(notifications.unreadCount()).toBe(1)
    expect(events.filter((e) => e.type === 'notification.created')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'notification.sent')).toEqual([])

    stop()
    notifications.dispose()
  })
})
