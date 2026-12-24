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

# Model lock

`GET /api/model-locks` lists `{locks: [{model, baseUrl, holder, blocked}]}`. `POST /api/threads/:key/take-model` is the user's confirmed take-over for that thread. Every route that moves a thread onto a held local model (`PATCH /:key`, `PUT /:key/routes`, `PATCH /:key/backend`, `PATCH /:key/model`, `POST` switch-model) answers **409** `{code: 'model_locked', model, holder}` unless the body holds `takeOver: true`. A new route that changes a thread's harness, model or route needs the same check (`refusedHeld`, then `takeIfAsked` after the save). `POST /api/threads` is not refused: such a thread is blocked at its first turn. The lock rules are in `packages/agent-backend/AGENTS.md` (Model lock).

## A membrane thread gets the membrane's workspaces

`createThreadManager(bus, dataDir, { membraneWorkspaceIds })` (bootstrap passes the membrane manager's lookup) makes `create()` the one place of the rule: when `workspaceIds` is not given and `membraneId` is, the thread takes that membrane's `workspaceIds` (then the first entity's org, else `[]`). Before this only the Forge rethink caller filled them, so `POST /api/threads {label, membraneId}` left `workspaceIds: []` and the client showed the thread under the global workspace. Every creator shares it: the POST route, the `thread_create` MCP tool, the rethink and membrane threads. Tests: `routes.test.ts` ("a membrane thread takes the membrane workspaces").
