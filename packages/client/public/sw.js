// Sovereign Service Worker — handles Web Push for agent thread-turn
// completions and agent notifications, and dismisses outstanding thread
// notifications when the thread is iterated.
//
// Push types shown or cleared here:
//   { type: 'thread.turn',  threadId, title, body, tag, unreadCount }
//   { type: 'thread.clear', threadId, tag }
//   { type: 'notification', title, body, tag, threadId? }  (notifications_send)
//   { type: 'voice.reply',  threadId, text }
//
// `tag: 'thread-<id>'` lets a fresh push replace an outstanding one for the
// same thread, and lets us dismiss by tag on clear. An agent notification has
// its own tag, so a thread clear leaves it.

const _SW_VERSION = 'sovereign-v1' // Reserved for cache-keyed upgrades

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let data
  try {
    data = event.data ? event.data.json() : null
  } catch {
    data = null
  }
  if (!data || typeof data !== 'object') return

  if (data.type === 'thread.clear' && data.tag) {
    event.waitUntil(
      self.registration.getNotifications({ tag: data.tag }).then((notifs) => {
        for (const n of notifs) n.close()
      })
    )
    return
  }

  // Voice reply fallback — the device had no WS connection when Hex
  // spoke, so the server sent the text via push instead of audio.
  // Show a notification with Hex's spoken text. Skip when a client
  // window already has focus (it received the audio via WS).
  if (data.type === 'voice.reply') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        const anyVisible = clients.some((c) => c.visibilityState === 'visible')
        if (anyVisible) return // client got audio via WS — no notification needed

        return self.registration.showNotification('Hex', {
          body: data.text || 'Voice reply',
          tag: 'voice-reply',
          renotify: true,
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          data: { threadId: data.threadId, type: 'voice.reply' }
        })
      })
    )
    return
  }

  if (data.type !== 'thread.turn' && data.type !== 'notification') return

  const title = data.title || 'Sovereign'
  const body = data.body || (data.type === 'thread.turn' ? 'Agent finished a turn.' : '')
  const tag = data.tag || (data.threadId ? `thread-${data.threadId}` : undefined)
  const options = {
    body,
    tag,
    renotify: true,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { threadId: data.threadId, unreadCount: data.unreadCount }
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const threadId = event.notification.data && event.notification.data.threadId
  event.waitUntil(
    (async () => {
      const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const target = threadId ? `/#thread=${threadId}` : '/'
      for (const client of clientsList) {
        // Same-origin window already open — focus it and ask it to navigate.
        if ('focus' in client) {
          try {
            await client.focus()
            client.postMessage({ type: 'sovereign:navigate', threadId })
            return
          } catch {
            /* fall through to openWindow */
          }
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(target)
      }
    })()
  )
})

// In-page → SW: explicit dismiss request (used by the client when it knows a
// thread has just been read).
self.addEventListener('message', (event) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'sovereign:dismiss-thread' && typeof msg.threadId === 'string') {
    const tag = `thread-${msg.threadId}`
    self.registration.getNotifications({ tag }).then((notifs) => {
      for (const n of notifs) n.close()
    })
  }
})
