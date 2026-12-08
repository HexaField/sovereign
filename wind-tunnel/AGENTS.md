# Wind tunnel (`wind-tunnel/`)

End-to-end regression tests against a Dockerised Sovereign instance with a mock Anthropic API. Scenarios (`wind-tunnel/src/scenarios/`) cover thread CRUD, chat roundtrip (full SDK → mock LLM → WS response), presence threads, thread-to-thread forwarding, scheduler jobs, WebSocket event propagation, config/membranes, context management, backend mixing, and LLM benchmarking.

## Isolation (HARD RULE — NON-NEGOTIABLE)

The wind tunnel runs **only inside Docker containers**. No `--native` mode exists — it was removed. The runner hard-refuses any `--sovereign-url` pointing at port 5801 (production). Scenarios must NEVER interact with the live production Sovereign instance. This rule applies to all agents, all sessions, no exceptions.

## Quick start

```bash
# Builds images, runs scenarios, tears down
./wind-tunnel/run.sh

# Single scenario
./wind-tunnel/run.sh --scenario s3

# LLM benchmark (prompt via env, runs against mock in Docker)
SWT_BENCHMARK_PROMPT="your prompt" ./wind-tunnel/run.sh --scenario s18
```

To judge a dependency or refactor, run the suite on the change **and** on its parent commit (a `git worktree add --detach` checkout; fill the ad4m submodule with `git submodule update --init --reference <main checkout>/vendor/coasys/ad4m vendor/coasys/ad4m`). Only a failure absent from the parent counts as a regression. Remove the worktree with `git worktree remove --force` (submodules block a plain remove). `--no-build` reuses whichever checkout built the image last, so rebuild before trusting it. Only one stack runs on a host at a time (fixed ports and subnet), and the compose project is named after the `docker/` directory, so every checkout shares it: check `docker ps` first, and set a `COMPOSE_PROJECT_NAME` of your own to keep your images. If `up` fails, a runner started by hand still reaches whatever answers on those ports.

## Writing scenarios — traps

- **Wait on the thread, not the stream.** Use `waitForThreadIdle(client, threadId, ms)` from `src/wait.ts`. An unfiltered `chat.status` wait ends on any thread's idle. Filter `chat.turn` waits on `threadId` and `turn.role` as well: a sent message's own user turn arrives first. Every backend ends a turn with its reply, then one idle. Chat synthesizes an idle at the reply and does not repeat it for the backend's own (`idleAnnounced` in `chat.ts`): a second idle for the same turn would end the next turn's wait at once. s58 checks on claude-code and local-llm that queued messages and replies alternate.
- **The mock resets before every scenario** (`POST /mock/reset`: scripts, log, canned transcript). Sovereign-side state (threads, voice devices, config) still carries over, so a scenario must clean up what it creates.
- **`mockLlmUrl` holds the runner's host-side address.** Never hand it to Sovereign: the container reaches the mock at `http://mock-llm:8900`, set in `docker/config.json`.
- **WS delivery:** a message consumed by a live `waitForWs` never enters the buffer, and `waitForWs('')` matches any type, buffered or live.
- **Token counts drive local-llm compaction.** The backend trusts server-reported `prompt_tokens` (streamed when `stream_options.include_usage` is set, as with llama.cpp). The mock reports about chars/4 of each request. Compaction also needs more than 12 messages, because the backend always keeps the last 10 verbatim, so fill with many rounds, not a few huge ones.
- **History versus model context.** `threadHistory` (`GET /api/threads/:id/history`) returns the original conversation, which compaction never alters. Compaction summaries live only in the model-context view: `fullHistory` (WS `chat.history.full`, backed by `getFullHistory`).
- **The build context mirrors a fresh checkout** (`.dockerignore`): host `node_modules`, `dist`, and `services/` (Python virtualenvs and training data, tens of GB) stay out.
- **Skips:** s10 (ad4m lane inactive), s18 (`SWT_BENCHMARK_PROMPT` unset), and s31 (local-llm threads have no `agents_spawn`) report a pass while skipping.

## The ad4m lane (`--ad4m`, s10)

s10 runs Sovereign's mention waker against a real executor with two agents. It needs two things the plain suite does not:

- **An executor image of the ad4m code under test.** `AD4M_SRC=<ad4m checkout> wind-tunnel/ad4m/build-exec-image.sh <tag>` wraps a release build that is already there (`cargo build --release -p ad4m --bin ad4m-executor --bin ad4m`, the local bootstrap seed `bootstrap-languages/local/dist`, and `bootstrap-languages/server-link-language/build/bundle.js`) with the checkout's own `docker-entrypoint.sh` on `ubuntu:26.04`. The base has to run the host-built binary; a 26.04 host links glibc 2.43, which 24.04 lacks. Pass the tag as `AD4M_EXEC_IMAGE` (default `swt-ad4m-exec:latest`). `run.sh` refuses to start without it.
- **The vendored SDK's build** (`vendor/coasys/ad4m/core/lib`, from `pnpm run build`): the provision step imports it to publish the neighbourhood.

Topology: one multi-user executor with two users, as WE's staging node hosts its users. Hex (Sovereign's agent; the waker uses its JWT) publishes the channel perspective as a neighbourhood over the server-link-language, templated with the lane's `link-server` (built from the submodule's `link-server/`); Holochain is off. Alex (a WE user, its own DID) joins by URL. On one executor a joined neighbourhood is the **same perspective with a second owner** (`install_neighbourhood_with_context`), so Alex's links, signed by Alex, land in the perspective Hex's waker watches; the provision step checks that with a probe link before Sovereign boots. Two executors would each need the shared-store languages of ad4m's `sharedStores.ts` to find each other's neighbourhood and language. s10 drives both agents over the executor's MCP (`add_model`, `instance_create`, host port 14561) and reads wakes from the mock log (the presence turn) and the presence-internal thread history (exactly one delivery per mention, also after a restart). Its cases: chip, name, DID, spoken line, alias class, text-only class and link plus name wake (1–4, 8–10); a substring, another DID and Hex's own write do not (5–7); a restart re-delivers nothing (11); a post root with only a mention link wakes (12, through Mentioning); replies hung off a feed line through `we://response` (`responses` on the classes, written with `instance_add_to_collection`) wake by mention link (R1, "@Hexo" chip, the wake's `Parents:` printed, not asserted) and by name (R2); a post comment root with only a mention link wakes too (R3, through Mentioning; `Parents:` printed, not asserted). It restarts the Sovereign container, so keep it out of a run with s9.

## The UI lane (`--ui`, `src/ui/thread-decisions-shots.ts`)

The images skip the client build unless `WITH_CLIENT=1` (compose: `SWT_WITH_CLIENT`, which `run.sh --ui` sets), so the isolated Sovereign on :5811 serves the UI. `./wind-tunnel/run.sh --ui [--baseline]` builds that image, starts the stack, runs the script instead of the scenarios and tears down. The script seeds a fixed scene through the tunnel's own API (two membranes, a thread "Release planning" with three open decisions across both, one answered, one for another thread), opens the client in Playwright (`playwright-core`, Chromium) at 1440x900 and 390x844 and takes `<prefix>-{desktop,mobile}-{header-badge,panel}.png` into `wind-tunnel/.screenshots/` (gitignored). It also asserts the badge count (3), the panel's rows (only this thread's open decisions), and that nothing was written to `/api/forge/views`. A last step, in a third desktop context (it changes the scene), answers two of the three (one by an option chip, one by text; they sit in two membranes) with every `/api/forge/decisions/resolve` response held back 8 s (a real thread can take the message that slowly), and asserts that within 3 s both rows have left the panel, the third remains and the badge reads 1. Needs a Chromium: playwright-core's pinned revision, or `SWT_CHROMIUM=<binary>` for another. Determinism: `page.clock` frozen at the newest seeded decision plus 3.5 h (ages read "3h"), animations and transitions off, UTC, en-US, light scheme, scale 1, one font stack (DejaVu Sans), and a pre-set device name (else the app opens System), and the header's status dot (the agent backend's connection, which flaps in the container) hidden (`visibility: hidden`, not a Playwright mask, which would paint over the panel's close button) in every shot with its state logged. Two runs on fresh containers give identical files. For "before" shots, run the lane from a checkout of the base ref that carries the lane's files: `git worktree add <dir> origin/main`, copy `wind-tunnel/` and `.gitignore` in, then `run.sh --ui --baseline` (prefix `before`, header shot only: the feature is absent).

**The thread list** (`--ui-script thread-overview-shots`) seeds three idle threads (one with a long title), one that gets a new turn while the page is open, one with two running subagents and one working (the mock holds those replies open for 180 s), then renames the oldest. No client has a thread focused while it seeds, so every reply counts as unread; a second WebSocket then sends `thread.focus` for all but "Quarterly report" and the long title, and the script checks `GET /api/threads` reports just those two unread. It takes `<prefix>-thread-overview-{desktop,mobile}[-dark][-new-turn].png` and `<prefix>-thread-overview-mobile-read.png`, and asserts the badges, that the rename moved nothing, that the open row shows the new reply, which rows show the unread dot (and its size, colour and place), and that opening a thread on one page removes its dot on the others (`--baseline` asserts nothing on the page).

**The Forge review tabs** (`--ui-script forge-review-shots`) seeds one realistic pull request (`fixtures/forge-review/`: `base/` and `head/` trees, `build-repo.sh`, and the description `pr-body.md` with its change-map block) and opens its card at 1440x900, plus the Review tab at 390x844. `build-repo.sh` fixes identity, dates and git settings, so its two commit shas (`main`, `feat/reservation-ledger`) are the same on every build: the image runs it into `/app/.wt-fixtures/forge-review/org/pantry` (with an `origin` of a GitHub URL for Forge discovery, `insteadOf` pointing git at a bare copy, so nothing leaves the container), and the script runs it on the host to read the shas it gives the mock GitHub. The script makes an org of `…/org`, waits until Graphcoder serves the checkout (before the first sync: a structure that failed is not retried for that head), seeds the mock, creates the membrane `forge-review` (repo `acme-labs/pantry` in `docker/config.json`), syncs, waits for the node's `structure.state` `ready`, then asserts `/api/forge/body`, `/api/graphcoder/patch` (six files) and `POST /api/graphcoder/change-map` (`bound`, no problems, three groups). It selects the card from the Kanban board (`sovereign:forge:mode` set to `kanban`; the card is `[data-testid="forge-kanban-card"][data-node=…]`) and takes `<prefix>-forge-review-{overview,review,graph,graph-step,graph-symbol,mobile}.png`: Overview, Review, Graph diff with "All changes", change-map step 1.1 selected, the `placeOrder` symbol clicked with its diff in the right pane, and the phone. The client's test ids sit in one `UI` block at the top of the script. Change the fixture and `change-map check --repo <dir> --base main --head feat/reservation-ledger --body fixtures/forge-review/pr-body.md` (the CLI, `packages/graphcoder-cli`, on a copy built by `build-repo.sh`) must still exit 0. `--baseline` takes only the Overview shot, from a checkout whose card has no tabs.

**The Forge canvas** (`--ui-script forge-canvas-shots`) seeds a small pantry shop on the same `forge-review` membrane (its three milestones and concept tree): two goals with five streams, seventeen open issues and pull requests over the milestones (#25 and #26 untagged, in untagged streams), a merged pull request and a closed issue in the past, five depends-on edges (#13 needs #21 of a later milestone), a stream milestone, concept places and labels. It asserts what `GET /api/forge` serves (nine concept pages: `README.md` and the eight its index links; a stream's milestone inherited; no milestone on #25 and #26; a stored position dropped when its item's milestone changes; a loop refused) and shoots at 1600x1000 `<prefix>-forge-canvas-{fit,focus,unscheduled,dragged,concepts,outline-goals,outline-concepts,plan,key,kanban}.png`: the canvas fitted with the ruler's counts, a stream picked in the Tree panel, the Not scheduled region zoomed in, a card dragged then reloaded (the stored place must not move; the script finds a card through the canvas's `data-selected-rect`), the Tree panel's Concepts tab with a page picked, the Outline grouped by goal and by concept, #13's Overview with its Plan section (and no Details tab), the Key, and the Kanban. The fitted shot is at dot detail (the past takes the left of it), so the focus and later shots carry the readable cards. `--baseline` skips places and positions and takes `fit`, `focus` and `tree`; the base checkout's `docker/config.json` must drop `forge.milestones` and `forge.mentalModels`, which its schema rejects.

**The file view** (`--ui-script thread-files-shots`) writes a few test files, opens three on one thread and checks the single header row at both widths, the phone's drawer, view picker and actions menu, and that a second context (another device) shows the same files after a live change and a reload, keeping its own unsaved edits. `README.md` has the shot names and the `--baseline` run.

**Pins and archive** (`--ui-script thread-list-shots`) seeds 30 threads, two of them pinned, and drives the header dropdown at both widths: scroll, ⋯ menu, rename, archive, then archive of the open main presence thread. It asserts through the API that the rename is stored, the archived history is readable and a new main thread exists. Shots: `<prefix>-thread-list-{desktop,mobile}-<step>.png`. `--baseline` skips the pin and presence checks and keeps the main thread.

**Drag to reorder** (`--ui-script thread-drag-shots`) seeds 22 threads, two of them pinned, and drags rows in the header dropdown and the Overview list, with a mouse at 1440x900 and with CDP touch at 390x844. It asserts the order on screen, in `GET /api/threads`, on a second page and after a reload, plus the "📌 Pin" and "Unpin" labels, Escape, edge scroll, a swipe and a plain click. Headless Chromium makes no `contextmenu` from a long synthetic touch (also on a blank page), so the script sends that event itself. Shots: `<prefix>-thread-drag-{desktop,mobile}-{picker,overview}-<step>.png`; the Overview ones are clipped to the list. `--baseline` makes the same gestures and asserts nothing. A `goto` of the URL already open with a `#thread=` hash does not reload the app: go to `about:blank` first.

**Thread folders** (`--ui-script thread-folders-shots`) seeds seven threads (one pinned, one unread) and, in the header dropdown and the Overview at both widths, makes folders, files chats from the ⋯ menu and by drag, closes, renames and deletes a folder, and searches by folder name. It asserts through `GET /api/thread-folders` and `GET /api/threads`, on a second page, and that the dropdown stays inside the window. Shots: `<prefix>-thread-folders-{desktop,mobile}-{picker,overview}-<step>.png`. A drag needs the list scrolled to the top first: a menu can leave it scrolled. `--baseline` shoots the list, the ⋯ menu and the search, and asserts nothing.

**The agent pickers** (`--ui-script route-picker-shots`) configures the CLI harnesses with `/bin/true` as their binary and a local endpoint the mock lists one model for, so no turn runs. It checks that each can be picked and saved at both widths, and moves a thread to another folder. It first drops the `summary` block of the container's config file, which the config schema rejects (`PATCH /api/config` would answer 400).

**The file-change storm** (`--ui-script file-tree-storm`) opens `shown/` in the file tree, leaves `hidden/a/b/c/` collapsed and writes 331 files into the two over about 3 s from inside the container. It prints the `/api/files/tree` requests, the peak in flight and the failures, and asserts at most 15 requests, at most 2 at once, none failed and the last file's row (`--baseline` asserts only that the page heard of every write). The server watches only the org roots it knows at boot, so a script that needs `file.changed` for a new root must restart the Sovereign container, as this one does. New UI scripts take their arguments, checks, polling and API calls from `src/ui/lib.ts`.

**Opening a large thread** (`--ui-script thread-load-timing`) seeds the 160 MB transcript of s54–s57 and measures, at 1440x900: a cold open, an open while a turn holds 200 live work items (the mock's `repeat` script runs 100 `Bash` calls, then holds the reply for 15 min), a dropped connection mid-turn, and a switch to the thread while the network is down for 15 s. The browser goes through a TCP proxy in the script, which drops and refuses connections. It prints one JSON row per case (the client's own `load-timing` report, long tasks, DOM nodes, `turnGroups` — 1 mid-turn unless the replay doubles the history; for the outage, `shownAfterMs`, `null` when the conversation had not shown after 90 s) and the server's log lines. `SWT_CPU=6` slows the page's CPU in the first three cases. It asserts that the conversation is on screen in the first three cases; the times are for reading.

**Performance budgets** (`--ui-script perf-budgets`) traces timed input on the real client with `measure` and `checkBudgets` from `packages/browser` (`packages/browser/AGENTS.md`, Budgets): a pointer sweep over the rows of the header's thread picker (30 seeded threads) and a wheel scroll of the 10 MB seeded conversation. It asserts counts and only reports times. `BUDGETS` holds the limits: measure first, then leave headroom. It uses the Chromium that `packages/browser` pins, not `SWT_CHROMIUM`, so run `pnpm install` at the repo root first. After a client change that raises a count on purpose, change the limit in the same commit. A new interaction also needs a check that it did something: a wheel that scrolls nothing passes every count.

**Chat switching and sending** (`--ui-script chat-send-history-shots`) holds or fails single browser requests (history, simple conversation, draft, send, upload) and has the mock hold a reply, then checks the pane's loading, empty and failed states, that late answers for a thread left stay off screen, that each send shows exactly one user bubble (pending, then the server's copy), and the queue box. It blocks the service worker, which would answer past the gates. Send each message text once per thread: the server drops a repeat for a few seconds, and the checks count bubbles by text.

**Synthetic touch drags** (`src/ui/split-shots.ts`, `thread-files-shots.ts`): space the CDP `touchMove` events out (about 20 ms) and rest before `touchEnd`. Moves sent back to back read as a flick, and headless Chromium then swallows the next tap, also on a page with no app code.

## Architecture

- **Mock LLM** (`wind-tunnel/mock-llm/server.ts`) — implements Anthropic `/v1/messages` (SSE streaming) with scripted response support via `POST /mock/script` (`repeat: N` makes a `toolUse` script call its tool N times in one turn, one call per result, before the reply).
- **Test client** (`wind-tunnel/src/client.ts`) — HTTP + WebSocket client with `timed()` latency sampling. Unwraps Sovereign's response wrappers (`{ threads: [...] }`, `{ thread: {...} }`, etc.).
- **Mock GitHub** (`wind-tunnel/mock-github/`, container `mock-github`, host port 8910, `ctx.mockGithubUrl`) — see below.
- **Scenarios** (`wind-tunnel/src/scenarios/`) — TypeScript modules implementing the `Scenario` interface.

## Speech: the mock voice models and s50

The mock also stands in for the voice models: the OpenAI endpoint (`/v1/chat/completions`, the voice LLM) and the TTS routes (`POST /synthesize`, `POST /synthesize/stream`). All answer at once by default. `POST /mock/voice-timing` makes them take real time until the next reset, with the defaults in `MEASURED_VOICE_TIMING` (a body overrides single fields):

- LLM: prompt at 1,130 tokens/s, then SSE at 41 tokens/s (a token is 4 characters).
- `/synthesize/stream`: 260 ms of audio per word, a first chunk after 670 ms whatever the length, then a real-time factor of 0.25; chunks of 1.2 s, then 2 s.
- `/synthesize`: 200 ms plus 0.25 × the audio.

**s50** (`s50-speech-queue.ts`) turns timing on and plays the speech queue as a device would: its fake player takes `durationMs` per clip, back to back, and answers `voice.tts.played`. It asserts chunk order and `done`, first audio within 2.5 s of the assistant turn, no clip arriving after the one before has ended, stop skipping to the next job, mute dropping everything with no backlog, a stale ack dropped, and a device that never reports not blocking the queue. Its summary line carries the measured numbers as JSON. A scenario that reads `voice.tts.audio` must send `voice.tts.played` for each clip, else the device's queue moves on only once the reply's length plus 5 s has passed (s22, s37, s39 report at once).

**s51** (`s51-device-voice.ts`) joins one device name as a voice node and browser tabs (told apart by the upgrade's User-Agent and `client`) and checks who gets the audio and who hears each `voice.tts.mute`. A mute outlives a scenario (the server stores it), so a scenario that mutes uses its own device name or unmutes before it ends.

**s52** (`s52-spoken-notifications.ts`) turns "Speak every reply" on for a thread and plays its voice node. A typed message's reply is spoken; the replies to a cron fired with `POST /api/crons/:id/run` and to another thread's `sessions_send` are not. Scripted `mcp__sovereign__notifications_send` calls from cron runs check `notification.new`, the spoken `notify` clip, the read round trip, and silence while muted. The node sends `ws.active`: a notification is spoken on the device name last active.

**s53** (`s53-thread-overview.ts`) checks what the thread list says about each thread (`packages/threads/AGENTS.md`, "Thread overview"). It restarts the Sovereign container while one thread is mid-turn, so, like s9 and s10, it needs the compose stack the runner can reach with `docker compose restart`.

**s54** (`s54-history-large-transcripts.ts`) and **s55** (`s55-session-meta-large-transcripts.ts`) check that large transcripts never block the server. `src/transcripts.ts` creates a thread per size (10, 80, 160 MB), runs one real turn so Claude Code registers the session, then overwrites its JSONL from inside the container with `fixtures/gen-transcript.mjs` (deterministic; nothing large is committed). s54 times thread history (first load, `limit=50`, two `before` pages, the WebSocket request); s55 times session-info and sessions/tree. Each call runs beside a `/health` probe every 100 ms, and the worst probe is the measure of what every other request waited. Budgets are generous: the host may be busy.

**s57** (`s57-turn-sync-large-transcripts.ts`) runs real turns on the 80 and 160 MB threads. s54 and s55 only read; here the CLI appends to the transcript and each result runs the history log sync. Each turn runs beside the same `/health` probe, until the prompt is in the history log, once. Seeding waits for the seed turn's own sync and then flushes the fixtures to disk: their write-back would otherwise stall the server's renames during the first turns.

**s56** (`s56-forge-overlay.ts`) measures what the Forge costs while nothing happens: five membranes over the same four mock repos (640 items), twelve working subagents on checkouts of PR branches and six PR watches. It waits for the history backfill (each page saves a cache, so graphs rightly rebuild until it ends), then watches 60 s: no auto-link assigns, no `forge.updated`, and no graph builds. It also probes `/health` every 100 ms and prints the wait, but does not assert it: on a container disk, synchronous writes outside the Forge (thread persistence, the bus logger) still stall the server, and a loaded host adds more. It prints the table, then checks that a new assignment still reaches `forge.overlay`. It stops the container twice to write and clear the PR watch file (`pr_watch` needs a real GitHub).

## Mock GitHub (`wind-tunnel/mock-github/`)

Answers what the forge adapter (`packages/forges`) sends, from an in-memory model (`model.ts`) that scenarios seed and mutate. The runner resets it before every scenario, like the mock LLM.

- **GraphQL** `POST /graphql` (or `/api/graphql`), dispatched by operation name: `ForgeChanges`, `ForgeIssues`, `ForgeBranches`, and the single reads `ForgeChange` / `ForgeIssue` (by `number`) (the queries in `packages/forges/src/queries.ts` — rename one and the mock answers with an error). Ordered by `updatedAt` desc, `first` ≤ 100, cursors, `states`, issue `since`. A missing repo, PR or issue answers `NOT_FOUND`, as GitHub does.
- **REST**: `GET /user`, `GET /repos/:o/:r/pulls/:n`, `…/commits/:ref`, `…/commits/:sha/check-runs`, `…/commits/:sha/status`, `…/compare/:base...:head`, `…/issues/:n/comments`, `…/pulls/:n/comments` (`per_page`/`page` + `Link`), `POST`/`DELETE …/issues/:n/assignees`. GETs carry an ETag and answer 304 to a matching `If-None-Match`. Every API call needs an `Authorization` header (any token).
- **Derived like GitHub:** "#N", "owner/repo#N" and issue/PR URLs in a body cross-reference their target (timeline items); "Closes/Fixes/Resolves #N" fills `closingIssuesReferences`; the check rollup comes from the head commit's runs and statuses; merging into the default branch closes those issues as completed; a review clears the reviewer's request. A check result does not move a PR's `updatedAt` (GitHub's behaviour too), so a since-sync alone misses CI changes.
- **Timestamps:** each mutation stamps a time strictly after the last one, so order is stable; seeds may set `createdAt`/`updatedAt`/`closedAt`/`mergedAt` explicitly (past dates make `since` cuts deterministic).

Control API (JSON bodies; every write returns the changed object):

| Route | Body | Does |
| --- | --- | --- |
| `POST /mock/github/reset` | — | Empty model, viewer `hex-agent`, clears the log and queued failures |
| `POST /mock/github/seed` | `{ viewer?, repos: [{ repo, defaultBranch?, branches?, issues?, pulls?, checks? }] }` | Replaces those repos whole (issues are added before PRs, so PR bodies cross-link them) |
| `POST /mock/github/repo` | `{ repo, defaultBranch? }` | Ensure an empty repo |
| `POST /mock/github/pr` | `{ repo, number?, title?, body?, state?, isDraft?, author?, assignees?, reviewRequests?, reviews?, labels?, head?, headSha?, base?, headRepo?, mergeable?, closes?, …times }` | Create (next number) or update a PR; bumps `updatedAt`. A new head branch is created |
| `POST /mock/github/issue` | `{ repo, number?, title?, body?, state?, stateReason?, author?, assignees?, labels?, …times }` | Create or update an issue |
| `POST /mock/github/review` | `{ repo, number, login, state }` | `APPROVED`/`CHANGES_REQUESTED`/`COMMENTED`/`DISMISSED`, or `REQUESTED` to request one |
| `POST /mock/github/checks` | `{ repo, sha \| branch \| pr, runs?, statuses?, append? }` | Set check runs (`{ name, status, conclusion }`) and statuses (`{ context, state }`) on a commit |
| `POST /mock/github/merge` | `{ repo, number, deleteBranch? }` | Merge an open PR |
| `POST /mock/github/comment` | `{ repo, number, login?, body, review? }` | Issue comment, or a PR review comment with `review: true` |
| `POST /mock/github/branch` | `{ repo, name, sha?, ahead?, behind?, delete? }` | Upsert or delete a branch; ahead/behind are against the default branch (what `compare` returns) |
| `POST /mock/github/assign` | `{ repo, number, add?, remove? }` | Change assignees as someone else on GitHub would |
| `POST /mock/github/fail` | `{ status, count?, path?, method?, retryAfter?, message? }` | The next `count` matching API requests (path prefix) fail with `status`; 403/429 default to a secondary-rate-limit message |
| `GET /mock/github/log` | — | Every API request: method, path + query, status, GraphQL operation and variables |
| `GET /mock/github/state` | — | The whole model |

s43 drives the adapter from the runner against this container: mapping, paging and `since`, assignee writes, ETag 304s, retries over injected 502s and a `Retry-After`, merge → issue closed. s45 and s46 drive the server's `/api/forge*` routes against it (see `packages/work-graph/AGENTS.md`).

## API response shapes (gotcha)

Sovereign wraps most REST responses. The wind tunnel client unwraps them:

| Endpoint               | Wire shape                         | Client method returns |
| ---------------------- | ---------------------------------- | --------------------- |
| `GET /api/threads`     | `{ threads: [...] }`               | `any[]`               |
| `POST /api/threads`    | `{ thread: {...} }`                | `any` (thread object) |
| `GET /api/threads/:id` | `{ thread: {...}, events: [...] }` | `any` (thread object) |
| `GET /api/crons`       | `{ crons: [...] }`                 | `any[]`               |
| `GET /api/membranes`   | `{ membranes: [...] }`             | `any[]`               |
| `GET /api/jobs`        | `[...]`                            | `any[]` (bare array)  |

Thread deletion sets `archived: true` (soft delete). `listThreads()` passes `?active=true` by default to exclude archived threads.

## Docker config

Sovereign runs on port 5801 inside Docker, exposed as 5811 on the host (avoids conflict with the live service). TLS disabled. Personality off. `ANTHROPIC_BASE_URL` points at the mock LLM container.
