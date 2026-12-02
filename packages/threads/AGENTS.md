# POST /api/threads model field (7314d20)

`POST /api/threads` previously ignored the `model` field in the request body. Any thread created with an explicit model (e.g. `model: "qwen3.8-27b"`) silently fell through to `DEFAULT_MODEL_FALLBACK` ("claude-opus-4-6"), making LiteLLM routing untestable via the REST API.

**Fix:** Three-part change in `packages/threads/src/`:

- `threads.ts create()` — added `model?: string` to opts and included it in the constructed `ThreadInfo`.
- `threads.ts projectToV2()` — added `model` to the schema-load whitelist so the field survives a restart.
- `routes.ts POST /api/threads` — extracts `model` from `req.body`, normalises it (strips a `provider/` prefix if present), passes the bare id to `threadManager.create()` and to `createSession()` as `{ provider: 'anthropic', model: bareId }`.

The `PATCH /api/threads/:key/model` route and `update()` were already correct — only `create()` and the POST route needed fixing.

# Open files (`ThreadInfo.openFiles`)

The files open in a thread's workspace belong to the thread, so every device on it shows the same list.

- **Shape:** `openFiles?: { paths: string[]; active: string | null }` (`packages/core/src/thread.ts`).
- **Write:** `PATCH /api/threads/:key` with `{ openFiles }` replaces the whole list; `null` removes it. The answer is `{ thread }`.
- **Rules** (`src/open-files.ts`, `parseOpenFiles`): `paths` are absolute path strings and `active` is null or one of them, else 400 with an `openFiles…` error. Repeats are dropped. Over `MAX_OPEN_FILES` (50) the earliest paths go; the active one stays. A load of `threads.json` applies the same rules and drops a value that fails them.
- A change goes out as a `thread.updated` patch (`patch.openFiles`, null when removed). It is not activity: `lastActivity` stays.
- The client half is in `packages/client/AGENTS.md`, "Open files".

# Thread overview: `lastActivity` and live state

The thread list (REST `GET /api/threads`, WS `thread.updated`) is the user's overview of what each thread is doing. It serves the stored record as it is.

- **`lastActivity` is the time of the thread's last real activity**: a message sent to it, work or streamed text from its run, an assistant turn. `threadManager.touch(id, at)` is the only thing that moves it, and only forward; pass the event's own time where one exists, so a late or replayed event does not read as new. The chat module decides what counts (`touchThread` / `noteOutput` in `packages/chat/src/chat.ts`; run output is recorded at most every 15 s). Not activity: `update()` (any setting), entity bindings, routed forge events, status events, system turns (restart continuations, watcher reports), history reads, server start. Never derive it from session file times: a restart rewrites those files. A stored record without a time loads as `createdAt`, else 0.
- **`agentStatus` and `runningSubagents` are live state.** `threads.json` always stores `idle` and 0 (`context-metrics` reads the file directly) and a load ignores what it says. Reset the status through `update()` (as `clear-lock` and `stop` do), never by writing the record, or clients miss it. The thread manager keeps both from the bus: `chat.turn.started` / `chat.turn.ended`, and `subagent.spawned` / `subagent.completed` / `subagent.failed` (`threads.ts`, "Live state"). A nested subagent counts on the thread at the top of its chain. Every change goes out as a `thread.updated` patch and leaves `lastActivity` alone.
- A subagent counts until its end event arrives, so every runner must emit one on every way out.

# Call threads: `toolProfile` and `ephemeral`

`ThreadInfo.toolProfile` names a key in `agentBackend.localLlm.toolProfiles` (restricts the local-llm tool set); `ephemeral: true` marks a thread that is dead once archived (the backend refuses further messages; history stays). Both are set at `POST /api/threads` and stored only when given. `DELETE /api/threads/:key` on an ephemeral thread always aborts the running session. See `packages/agent-backend/AGENTS.md`.
