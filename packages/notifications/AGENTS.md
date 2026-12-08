# Notifications (`packages/notifications/`)

## Two kinds

A background run (cron, subagent report, restart) is never spoken or pushed by itself. It reaches the user through a notification: an automatic rule, or the agent calling `notifications_send`.

| Made by | Call | Bus events | Reaches |
| --- | --- | --- | --- |
| a rule (`rules.ts`), the AD4M bridge | `create` | `notification.created` | the list, the `notifications` WS channel |
| `notifications_send` (both backends) | `send` | `notification.created`, then `notification.sent` | the same, plus every web push subscription and speech |

- **Only `send` pushes and speaks.** Rules fire too often. Voice replies speak `notification.sent` (`packages/voice/AGENTS.md`), so a new source that must stay silent calls `create`.
- Never append to the store directly: the in-memory list serves reads, and only `create` and `send` fill it.
- **Push:** payload `{type: 'notification', title, body, tag: 'notification-<id>', threadId?}`, held 24 h for an offline phone. `client/public/sw.js` shows it and opens the thread.
- **Thread link:** when the calling session belongs to a thread, `notifications_send` stores `entityType: 'thread'` and `entityId: <threadId>`, in place of any `entityId` the agent passed. Any other caller (a subagent) keeps the agent's `entityId` (`agent-backend/src/mcp-deps.ts`).

## Client contract

A browser tab and a desktop voice node use the same one. A client outside a browser needs no `Origin` header and no login (`server/src/request-guard.ts`).

- Subscribe `{type: 'subscribe', channels: ['notifications']}`.
- `notification.new`: the notification's fields (`id`, `title`, `body`, `severity`, `entityId`, `entityType`, `timestamp`, `read`, …).
- `notification.read {ids}`: the ids that just became read.
- Mark read: `PATCH /api/notifications/read {ids}`.
- `GET /api/notifications/unread-count` → `{count}`: read it on connect.
- `PATCH /api/notifications/dismiss {ids}` also lowers the count, with no WS message.
