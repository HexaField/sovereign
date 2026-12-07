# Chat Architecture

## Data Flow

```
Client (SolidJS)                    Server (Express)                    Claude Code SDK
     │                                   │                                    │
     ├──GET /api/threads/:key/history────►│──readClaudeCodePage(JSONL tail)────┤
     │◄─────────JSON {turns, hasMore}─────┤                                    │
     │                                   │                                    │
     ├──GET /api/threads/:key/events─────►│ SSE connection                     │
     │◄─────────SSE: status, work,────────┤◄──in-process events ───────────────┤
     │          stream, turn, etc         │                                    │
     │                                   │──JSONL poll (2s interval)───────────┤
     │◄─────────SSE: work (tool calls)────┤   (reads new bytes from file)      │
```

## History Loading

- **HTTP GET** `/api/threads/:key/history` — reads the JSONL from its end: the last 2000 messages, or with `limit` / `before` only as far as the page needs (`packages/agent-backend/AGENTS.md`, Reading transcripts)
- Cached:
  - `historyResponseCache` in routes.ts — 5s TTL, prevents re-serialization (auto-cleaned every 30s)
- Client fetches history immediately on SSE connect, with 3 retries on failure

## Live Events (SSE)

- Server-Sent Events at `/api/threads/:key/events`
- Events: `status`, `stream`, `work`, `turn`, `compacting`, `error`, `backend-status`, `queue`, `user-message`
- On connect: sends `backend-status` and `queue`, replays cached live state (status, work items, stream text)
- Backend events → chat.ts EventEmitter → SSE endpoint
- Keep-alive ping every 30s

## Outbound Queue

- One queued message per thread is in flight: `pumpQueue` sends the head and holds the gate (`inFlightByThread`)
- Only the backend's `chat.status: idle` ends the turn and releases the gate (also: abort and stuck-status recovery). A `chat.turn` never does: system turns (compaction, hook output) arrive mid-run
- The gate does not name a turn, so a backend MUST send exactly one `idle` per turn, after the reply. An earlier or second `idle` releases two messages, and a queued message then shows above the reply it waited for
- "Send now" (`forceSend`) bypasses the gate

## JSONL Polling

- The in-process backend doesn't always stream tool_call/tool_result events
- When agent status is `working`/`thinking`, polls JSONL file every 2s
- Reads only NEW bytes (tracks file position)
- Starts on: backend status change to working/thinking, or SSE client connect if agent is already active
- Stops on: status → idle, or last SSE client disconnects
- Tracks seen tool IDs to avoid duplicates

## Caches

| Cache                | Location  | Invalidation              | Bounds              |
| -------------------- | --------- | ------------------------- | ------------------- |
| historyResponseCache | routes.ts | 5s TTL, turn events       | auto-cleaned 30s    |
| currentWork          | chat.ts   | cleared on turn/idle      | capped at 200 items |
| currentStatus        | chat.ts   | cleared on turn           | per-thread          |
| currentStreamText    | chat.ts   | cleared on turn/tool_call | per-thread          |

## SSE Client Tracking

- `sseClientCount` map tracks active SSE connections per thread
- `trackSSEClient` on connect, `untrackSSEClient` on `req.close`
- JSONL polling stops when count reaches 0

## Failure Modes

- Stuck status: 5-minute timeout auto-resets to idle
- History fetch failure: client retries 3 times with backoff
- SSE disconnect: EventSource auto-reconnects (browser built-in)
- WS disconnect: exponential backoff reconnect with jitter
