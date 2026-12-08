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

`ThreadInfo.toolProfile` names a key in `agentBackend.localLlm.toolProfiles` (restricts the session's tools, on local-llm and claude); `ephemeral: true` marks a thread that is dead once archived (the backend refuses further messages; history stays). Both are set at `POST /api/threads` and stored only when given. `DELETE /api/threads/:key` on an ephemeral thread always aborts the running session. See `packages/agent-backend/AGENTS.md`.

**Harness and model of a call.** A `toolProfile: 'call'` create that names no `harness` (or `backend`) takes config `calls.harness`; one that names no `model` takes `calls.model`, only when the thread is on `calls.harness`. Both are read at every create (`opts.callDefaults`). A thread with a tool profile on a backend that cannot be limited to the call tools (ACP) is a **400**, at create and on every later harness change (`PATCH`, `PUT` harness, rebind); so is a backend that is not enabled.

**`tile`.** `tile?` is the base URL of the call's tile edit API, only for `toolProfile: 'call'`. It must be `http` on `127.0.0.1`, `[::1]` or `localhost` with no path, else **400** (the server sends requests to it). Stored on the thread, set at creation only. Without it the thread has no `call_tile` tool.

**`listen` (input of a call thread).** `POST /api/threads` takes, for a `toolProfile: 'call'` thread, `listen?: {mode: 'stt'|'waker', perspective?, record?}`; it is stored on the thread (`ThreadInfo.listen`, set at creation only) and shown by GET. `mode` missing takes config `calls.defaultInput` (default `stt`). `stt`: a participant process posts the lines (`POST /api/chat/send`). `waker`: Sovereign subscribes to the call record in AD4M and feeds the lines in itself (`packages/ad4m/AGENTS.md`, "Call record feed"); it needs `perspective` (a perspective UUID on the agent's executor) and `record` (`ad4m://obj/<24 lowercase letters>`), else **400**; **409** when AD4M is not connected; `listen` on a non-call thread is a 400. A refused body creates no thread. The routes take the hooks as `opts.callInput` (`check` before create, `start` after, `stop` on `DELETE`); the server builds them in `packages/server/src/call-input.ts`, and `stopAll` runs at shutdown. A failure of the waker input (the subscription, a line that could not be sent) is shown on the thread as a `chat.error`.

**The gate (`calls.*` config).** In waker mode a line holds one of `calls.addressNames` (default `['Hex']`) as a whole word, case-insensitively (`hexagon` does not match) to start a turn; every other line is sent `contextOnly`. `calls.followUpMs` (default 0 = off): with a value above 0, lines within that many ms after an addressed line also start turns; only an addressed line renews the window, never a follow-up or Hex's own reply. Lines go in as `Name: words`. The rule is the pure `gateLine` in `packages/ad4m/src/call-gate.ts`, exported for the stt participant to reuse. Config keys: `calls.defaultInput`, `calls.addressNames`, `calls.followUpMs` (types, defaults and schema in `packages/config/src`).

# Pins, order, archive and labels

- **Pin:** `PATCH /api/threads/:key` with `{ pinned: boolean }` (any other type is a 400) sets or removes `ThreadInfo.pinnedAt`, the time of the pin. The `thread.updated` patch carries `pinnedAt`, null when removed. It is not activity: `lastActivity` stays. The order of the lists is the client's (`packages/client/AGENTS.md`, "Thread lists").
- **Order:** `POST /api/threads/reorder` with `{ ids, pinned? }` places the given threads in that order (1 to 1000 unique ids; an unknown id is a 404 and changes nothing). `ids` is what one list shows, so threads outside it keep their `sortOrder` (`sort-order.ts` reuses the numbers the listed threads hold). `pinned` pins or unpins the listed threads in the same call. Only changed threads send `thread.updated`; `sortOrder` or `pinnedAt` null means removed. A pin or unpin by `PATCH` removes `sortOrder`. A reorder is not activity.
- **Archive:** `DELETE /api/threads/:key` marks the record `archived` and keeps all history. It works on every thread, the presence threads included. An archived thread loses its `presence` role, and the presence module then makes a replacement (`packages/presence/AGENTS.md`).
- **Labels:** `getByLabel` returns a live thread before an archived one with the same label, because a replaced presence thread keeps its name.

# Folders

- **One level, named by the user.** A folder is `{ id, name }` in `<dataDir>/thread-folders.json` (atomic write). A thread is in at most one folder: `ThreadInfo.folderId`. Folders are global, not per workspace.
- **Routes:** `GET`/`POST /api/thread-folders`, `PATCH`/`DELETE /api/thread-folders/:id`, `PUT /api/threads/:key/folder` with `{ folderId }` (`null` takes it out). A name is trimmed, 1 to 80 characters and unique without regard to case (409); at most 500 folders.
- **Events:** `thread.folders` carries the whole folder list. A thread that moves sends `thread.updated` with `folderId` and `sortOrder` (`null` means removed). A change that changes nothing sends nothing.
- **A move** removes `sortOrder` (the thread goes to the top of its new list) and keeps the pin. It is not activity. `POST /api/threads/reorder` refuses ids from two lists (400).
- **Delete** removes the folder and takes its threads, archived ones too, back to the main list. It never archives or deletes a thread.
- **An unreadable folder file** is copied to `thread-folders.json.corrupt` and the server starts with no folders. Threads keep their `folderId`, and a `folderId` with no folder counts as the main list (server `reorder`, client `folderOf`). So the user can repair the file and get the folders back.
