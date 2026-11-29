import { randomUUID } from 'node:crypto'
import type { EventBus, BusEvent } from '@sovereign/core'
import type { Notification } from './types.js'
import { createNotificationStore, type NotificationStore } from './store.js'
import { createRuleEngine, interpolate, seedDefaultRules, type RuleEngine } from './rules.js'
import { createPushManager, type PushManager, type PushSubscription } from './push.js'

export interface NotificationsConfig {
  ttlMs?: number
  onNotification?: (n: Notification) => void
}

/** How long the push service holds an agent's notification for a phone that is offline. */
const AGENT_PUSH_TTL_SECONDS = 24 * 60 * 60

export interface Notifications {
  /** Store a notification made outside the rule engine and announce it
   *  (`notification.created`). */
  create(notification: Notification): void
  /** A notification an agent sent on purpose (`notifications_send`). Unlike
   *  one from the automatic rules or a bridge, it also goes to every web push
   *  subscription and is announced as `notification.sent`, which voice replies
   *  speak. */
  send(notification: Notification): void
  list(filter?: {
    severity?: string
    read?: boolean
    limit?: number
    offset?: number
    groupBy?: string
  }): Notification[]
  listGrouped(): Array<{ entityId: string; entityType?: string; unreadCount: number; notifications: Notification[] }>
  unreadCount(): number
  markRead(ids: string[]): void
  dismiss(ids: string[]): void
  pushSubscribe(deviceId: string, subscription: PushSubscription): void
  pushUnsubscribe(deviceId: string): void
  dispose(): void
  /** Push subscription manager — exposed so bootstrap can wire it into the
   *  presence orchestrator (sendAll on thread-turn completion / clear). */
  pushManager: PushManager
  /** Exposed for testing */
  _store: NotificationStore
  _ruleEngine: RuleEngine
  _pushManager: PushManager
}

const getByPath = (obj: unknown, pathStr: string): unknown => {
  const parts = pathStr.split('.')
  let cur: unknown = obj
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[p]
  }
  return cur
}

export const createNotifications = (bus: EventBus, dataDir: string, config?: NotificationsConfig): Notifications => {
  // Seed default rules on first startup
  seedDefaultRules(dataDir)

  const store = createNotificationStore(dataDir)
  const ruleEngine = createRuleEngine(dataDir)
  const pushManager = createPushManager(dataDir)

  let notifications: Notification[] = store.readAll()

  const persist = (): void => {
    store.overwrite(notifications)
  }

  const handleEvent = (event: BusEvent): void => {
    const rule = ruleEngine.match(event)
    if (!rule) return

    const notification: Notification = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      severity: rule.severity,
      title: interpolate(rule.titleTemplate, event),
      body: interpolate(rule.bodyTemplate, event),
      source: event.source,
      read: false,
      dismissed: false,
      ...(rule.group ? { group: rule.group } : {})
    }

    // Populate entity fields from rule config
    if (rule.entityType) {
      notification.entityType = rule.entityType
    }
    if (rule.entityIdField) {
      const entityId = getByPath(event, rule.entityIdField)
      if (entityId !== undefined) {
        notification.entityId = String(entityId)
      }
    }

    create(notification)
  }

  const announce = (type: string, payload: unknown): void => {
    bus.emit({ type, timestamp: new Date().toISOString(), source: 'notifications', payload })
  }

  const create = (notification: Notification): void => {
    notifications.push(notification)
    store.append(notification)
    config?.onNotification?.(notification)
    // For the WS broadcast
    announce('notification.created', notification)
  }

  const send = (notification: Notification): void => {
    create(notification)
    const { id, title, body, entityId, entityType } = notification
    void pushManager.sendAll(
      {
        type: 'notification',
        title,
        body,
        tag: `notification-${id}`,
        ...(entityType === 'thread' ? { threadId: entityId } : {})
      },
      { ttlSeconds: AGENT_PUSH_TTL_SECONDS }
    )
    announce('notification.sent', notification)
  }

  const unsub = bus.on('*', (event) => {
    queueMicrotask(() => handleEvent(event))
  })

  const archiveExpired = (): void => {
    if (!config?.ttlMs) return
    const cutoff = Date.now() - config.ttlMs
    const before = notifications.length
    notifications = notifications.filter((n) => new Date(n.timestamp).getTime() > cutoff)
    if (notifications.length !== before) persist()
  }

  const ttlInterval = config?.ttlMs ? setInterval(archiveExpired, Math.min(config.ttlMs, 60000)) : null

  const list = (filter?: {
    severity?: string
    read?: boolean
    limit?: number
    offset?: number
    groupBy?: string
  }): Notification[] => {
    let result = notifications.filter((n) => !n.dismissed)
    if (filter?.severity) result = result.filter((n) => n.severity === filter.severity)
    if (filter?.read !== undefined) result = result.filter((n) => n.read === filter.read)
    const offset = filter?.offset ?? 0
    const limit = filter?.limit ?? result.length
    return result.slice(offset, offset + limit)
  }

  const listGrouped = (): Array<{
    entityId: string
    entityType?: string
    unreadCount: number
    notifications: Notification[]
  }> => {
    const active = notifications.filter((n) => !n.dismissed)
    const groups = new Map<string, Notification[]>()
    for (const n of active) {
      const key = n.entityId ?? '_ungrouped'
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(n)
    }
    return Array.from(groups.entries()).map(([entityId, notifs]) => ({
      entityId,
      entityType: notifs[0]?.entityType,
      unreadCount: notifs.filter((n) => !n.read).length,
      notifications: notifs
    }))
  }

  const unreadCount = (): number => {
    return notifications.filter((n) => !n.read && !n.dismissed).length
  }

  const markRead = (ids: string[]): void => {
    const idSet = new Set(ids)
    const newlyRead = notifications.filter((n) => !n.read && idSet.has(n.id))
    for (const n of newlyRead) n.read = true
    persist()
    if (newlyRead.length) announce('notification.read', { ids: newlyRead.map((n) => n.id) })
  }

  const dismiss = (ids: string[]): void => {
    const idSet = new Set(ids)
    for (const n of notifications) {
      if (idSet.has(n.id)) n.dismissed = true
    }
    persist()
  }

  const pushSubscribe = (deviceId: string, sub: PushSubscription): void => {
    pushManager.subscribe(deviceId, sub)
  }

  const pushUnsubscribe = (deviceId: string): void => {
    pushManager.unsubscribe(deviceId)
  }

  const dispose = (): void => {
    unsub()
    ruleEngine.dispose()
    if (ttlInterval) clearInterval(ttlInterval)
  }

  return {
    create,
    send,
    list,
    listGrouped,
    unreadCount,
    markRead,
    dismiss,
    pushSubscribe,
    pushUnsubscribe,
    dispose,
    pushManager,
    _store: store,
    _ruleEngine: ruleEngine,
    _pushManager: pushManager
  }
}
