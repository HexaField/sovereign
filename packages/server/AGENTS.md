# Service lifecycle

Sovereign runs under a supervisor (a systemd user unit, `sovereign.service`, on Linux). `bin/sovereign` drives it: `build`, `status`, `start`, `stop`, `restart`, `logs`, `health`. Production serves the compiled `packages/server/dist/index.js`, so source edits change nothing until `bin/sovereign build` runs.

Never signal the server pid directly. Use `bin/sovereign restart` or the supervisor's own restart command — a direct kill leaves the supervisor's view of the process stale, which is the first step of the failure below.

## Shutdown must call `process.exit()`

`packages/server/src/index.ts` handles SIGINT and SIGTERM. Registering those listeners overrides Node's default terminate-on-signal, so the handler **must** exit explicitly. Sovereign always holds open handles (agent-backend subprocesses, websockets, intervals), so without an explicit exit the process cleans up and then keeps running.

The observed failure chain, if that exit is missing:

1. The supervisor sends SIGINT; the process shuts down but survives.
2. The supervisor loses track of it; the process re-parents to init while still holding `.sovereign.lock` and the server port.
3. Each replacement start correctly refuses to boot on the held lock.
4. With unlimited restarts, this loops silently and indefinitely (observed 2026-08-01: 41,901 restarts across 58 hours).

## Required supervisor directives

- **A start rate limit** (`StartLimitIntervalSec` + `StartLimitBurst`). Without it, a persistent start failure retries forever and stays invisible. With it, the unit lands in `failed`, where a status check surfaces it immediately.
- **`KillSignal=SIGINT`** — the server's graceful path.
- **`TimeoutStopSec`** of ~30s. Shutdown only flushes to disk and closes streams. In-flight LLM turns are severed deliberately; the resume orchestrator picks them up on the next boot.
- **`Restart=on-failure`**, paired with the start rate limit above.

## Single-instance lock

`packages/server/src/lockfile.ts` holds the policy; `.sovereign.lock` lives in the data dir. Two invariants, both covered by `lockfile.test.ts`:

- A live lock holder that is **not** a Sovereign process never blocks a boot. Pids get recycled, and a false positive wedges the service permanently.
- `release()` only unlinks a lock the calling process owns. An instance that loses the race and exits must not disarm the guard for the winner.

The lock is a diagnostic aid, not the only guard — the port bind fails independently if two instances ever race. The server also re-checks lock ownership every 30s and logs loudly if the lock vanishes or changes hands, because a disarmed guard is otherwise completely silent.

## Only one unit may manage the service

`bin/sovereign` drives the **user-scope** unit (`systemctl --user`). A system-scope unit of the same name is a duplicate, and duplicates are destructive here: on 2026-08-01 a leftover `/etc/systemd/system/sovereign.service` was still `enabled`, crash-looping every ~11s on `EADDRINUSE`, and carried

    ExecStartPre=/bin/rm -f .../.sovereign.lock

so it deleted the healthy instance's lock roughly five times a minute. Never write an `ExecStartPre` that removes the lock — that defeats the guard by design, and it converts a clean "refusing to boot" into an instance race.

To audit both scopes:

    systemctl --user status sovereign.service
    systemctl status sovereign.service        # must not exist / must be disabled

# Request guard (`packages/server/src/request-guard.ts`)

Sovereign has no login, by design: the network (loopback, tailnet ACLs) decides who reaches the port. Do not add login or tokens. That leaves the user's own browser as the attack path: any page they open can send requests to the server's address. The guard is the first middleware and the WebSocket `verifyClient`. It refuses a browser request from another site and sends no CORS headers (`cors()` is gone).

- **No `Origin` and no `Sec-Fetch-Site`** (curl, voice nodes, MCP, Node `fetch`, the server itself): allowed, Host unchecked.
- **`Sec-Fetch-Site: cross-site`**: refused, except a GET navigation to the app shell (a link into Sovereign) and a no-cors GET of `/api/files/view/…` (a sandboxed page loading the files beside it).
- **`Origin`**: allowed when its host:port is the request's `Host` or `X-Forwarded-Host` (tailscale serve keeps Host; the Vite dev proxy sets `xfwd`), or listed in `server.allowedOrigins` (read on every request).
- **Host of a browser request** must look local (IP, localhost, single label, `.ts.net`, `.local`, `.lan`, `.internal`, `.home.arpa`, this machine's hostname, an allowed origin's host). This stops DNS rebinding.

A new front end on another origin (a custom DNS name, another port) gets 403 `refused: … (see server.allowedOrigins)`. Recovery without a browser: `curl -X PATCH localhost:<port>/api/config -H 'content-type: application/json' -d '{"server":{"allowedOrigins":["https://name:port"]}}'` (curl sends no Origin), or edit `config.json` and restart.

The file routes are confined as well: a `project` must be inside an org root or `workspace.root`; absolute-path reads may also reach the home dir; symlinks are resolved first. Git refs go after `--end-of-options` and are refused with a leading `-`.

# Logs that show slowness

Every console line starts with an ISO time (`timestampConsole`, `src/observability.ts`). These lines say where time went; the thresholds are constants beside the code that logs.

| Line | When |
| --- | --- |
| `[slow-request] METHOD route status=N ms=N bytes=N` | a response took 1 s or more (event streams excluded; `status=aborted` when the client left first) |
| `[event-loop] stalled max=Nms p99=Nms window=Nms` | the loop was held 250 ms or more in a 10 s window |
| `[sse] connect thread=… status=… items=N bytes=N ms=N` | each thread event stream, after its replay (`packages/chat/src/routes.ts`) |
| `[ws-history] thread=… turns=N items=N ms=N` | each history sent over the WebSocket (`packages/chat/src/chat.ts`) |
| `[thread-open] thread=… reason=open\|reconnect totalMs=N historyMs=N …` | a browser reports an open that took 2 s or more, or had a failed history request |

`[thread-open]` is the browser's own view (`packages/client/AGENTS.md`, Opening a thread), so it covers the network and rendering, which the server cannot see. A browser that never gets back online sends nothing.

# Data stores

- `<dataDir>/ad4m-authored.json` — the AD4M messages each thread wrote (`packages/ad4m/src/authored.ts`), read by the waker to route replies; pruned by age (`ad4m.routing.retainMs`).

# Data stores without a live module

Sovereign never deletes recorded data. These paths were written by modules that no longer exist; the files are kept on purpose and nothing reads them today.

- `<dataDir>/webhooks/` — written by `packages/server/src/webhooks/` (receiver + store), removed with the dead webhook pipeline.
- `<dataDir>/summaries/*.json` — written by `@sovereign/summary` (`summary-service.ts`), removed; the voice conversation summary owns the `/api/threads/:id/summary` route.
- `<dataDir>/presence/presence-digest.json` — written by `presence/src/digest.ts`, removed.
- `<dataDir>/presence/task-digest.json` — written by `tasks/src/task-digest.ts` (TaskDigest), removed: it fed the internal presence thread tokens nothing used.
- `<dataDir>/recordings/<org>/` and `<dataDir>/meetings/<org>/speakers.json` — written by `@sovereign/recordings` (audio upload, transcription queue, transcript search) and the meetings import, summary and speaker-label code, all removed with their `/api/orgs/:orgId/recordings*` and `/api/orgs/:orgId/meetings*` routes. `@sovereign/meetings` keeps only the meetings store that the `meetings` agent tools read.
- `<dataDir>/reviews/` — written by `@sovereign/review` (`<org>/<proj>/reviews.json`, `meta.json`) and `@sovereign/diff` (`<id>.json` changesets), both removed.

# PDF export (`packages/server/src/routes/export-pdf.ts`)

`POST /api/export/pdf` takes `{ markdown }`, renders it with `marked` and prints it through `BrowserService.printPdf`: a fresh headless Chromium (Playwright's, see `packages/browser/AGENTS.md`) per call, JavaScript off, every request except `data:` URLs blocked, so remote images in a message never load. No Chromium → 503 (`BrowserUnavailableError`). The chat's thread and message export menus call it (`packages/client/src/features/chat/export.ts`).

# Chat uploads (`POST /api/uploads`)

The route is `createChatRoutes` in `packages/chat/src/routes.ts`. Multer streams each file (up to 20 a request) to `<dataDir>/uploads/<id>-<name>`, so the size costs disk, not memory. Config `uploads.maxFileMb` (default 2048, 2 GiB) is the only size limit. The workspace's `POST /api/files/upload` (`packages/files`) takes the same limit. It is read on each request, so a change takes effect without a restart. A larger file gets a 413 `{ error: "<name> is larger than 2 GB" }`, and the whole batch is dropped, partial copy included. Other multer refusals get a 400 with a reason. The client checks no size itself: it shows the server's `error` (`packages/client/src/features/chat/upload-failure.ts`). `index.ts` sets `server.requestTimeout = 0`, since Node's default of 300 s ends a big upload on a slow link. `headersTimeout` (60 s) still applies. `express.json`'s 50 MB limit covers only JSON bodies, never multipart. A proxy in front (for example `tailscale serve`) can add its own cap.

The hazard monitor and PR watch live in `src/hazards/AGENTS.md` and `src/pr-watch/AGENTS.md`. The Graphcoder composition root (`src/graphcoder.ts`) is described in `packages/graphcoder-core/AGENTS.md`.

## Thread review routes (the IDE's Work view)

- `GET /api/threads/:id/review` (`routes/thread-review.ts`) is the Work view's one read. It lists the PRs and issues the thread owns (`ownership.listOwned(thread, {done: true})`: the pending ones plus the 20 most recently finished), grouped by repo. Every item carries `kind` (`pr`/`issue`), `transientState` (the agent's one-line status), `comments` (the poll's total, `null` = not read) and `ownActivityAt` (our last action the sync cache can date, from `ForgeService.activityOf`, the `activity` dep; no GitHub call; pushes and reviews carry no time there, so they do not date "us"); `updatedAt` falls back from the change to the issue to `activity`, and `reviewState` falls back to the poll's decision (`review_required` reads as `pending`). An issue has no branch, CI, review or worktree, and a repo of issues only makes no git call. Each PR also has its CI state, its Forge node (`nodeId`, `membrane`), its branch (`ScmBranchReview`: tip, merge base, ahead/behind) and the worktree that has it checked out. `state` is the cached change's, else the ownership item's. `updatedAt` (the change's last activity, `null` until synced), `mergeable` (`true`/`false`/`null`) and `reviewState` (`reviewVerdict(change.reviewers)`: any `changes_requested` wins, else any `requested` is `pending`, else any `approved` is `approved`, else `null`; comments and dismissed reviews count for nothing) come from the cached change (with the fallbacks above): the route makes no forge call, and the Work view's horizon, groups and sorts read them. `title` is the PR's own: the cached change's title, else the task name without its `owner/repo#N ` or `PR #N: ` prefix (`itemTitle` in `packages/tasks/src/ownership.ts`, which `listOwned` applies too). A repo's checkout comes from the thread's repo view and every org project; a PR whose repo has no checkout, or whose branch has no worktree, is still listed (`checkout: null`, `worktree: null`). The branch and worktree facts come from `ScmService.review` (`packages/git/src/scm/service.ts`, `git worktree list --porcelain`). `worktrees` lists only the repo's main checkout and the worktrees that hold a PR head branch of the thread, and only those get a `git status` (uncommitted count; the main checkout's is 0 unless it holds a head). A repo can have 80 worktrees; looking at all of them took 20 s on a thread with 98 PRs. Cost per repo: one `worktree list`, per kept worktree one `rev-parse` (cached) plus one `status`; one `for-each-ref` that resolves every PR's tip and base; per PR whose tip and base exist, one `merge-base` and one `rev-list --count`, run in parallel. Those two answers are cached in the service by the pair of commit shas (and repo path), which are immutable, so they never go stale and need no invalidation: a repeat read with unchanged refs makes only `worktree list`, `for-each-ref` and the per-worktree `status`, and a new commit on one branch recomputes only that branch (the cache holds 4000 pairs, in-flight promises shared, failures dropped). The graph route caches its parsed `git log` the same way, by tips, stops and limit (48 entries), and reads the ref pills live. The worktree `status` is not cached: `baseStatus` would add `symbolic-ref` and often a `rev-list` on a cold read for a count that `git status` already gives. Every git call waits in the shared four-slot limiter (`runGit`), and inside the server one call costs far more than the same call in a shell, so the call count sets the route's time.
- `GET /api/scm/:checkout/graph?branch=<head>:<base>` (repeatable; `packages/git/src/scm/routes.ts`) takes at most 200 branches (`GRAPH_BRANCHES_MAX`; more is a 400 "at most 200 branches"; the argv stays near 17 kB, far under the OS limit, so no `--stdin`) and returns up to 300 commits (`GRAPH_COMMITS_MAX`) of those branches, `git log --topo-order` from the tips with `^<merge-base>` exclusions, each with parents and ref names (`truncated` says when it cut). A commit's files and diff are the existing `changes?against=commit:<sha>` and `diff` routes.
- `GET /api/forge/node?membrane=&node=` (`packages/work-graph/src/routes.ts`) returns one node with its structure. `ForgeService.changeOf(repo, number)` finds a synced change by slug and number (cache only); `issueOf` does the same for an issue. `routes/forge-node.ts` `forgeNodeOf` turns them into an item's `nodeId` and `membrane`, for the thread review and items routes alike.
- Take, move and release are `routes/thread-items.ts`: `POST /api/threads/:id/items { item }` (a URL or `owner/repo#n`) answers `{claim}`, `POST /api/threads/:id/items/:taskId/move { threadId }` answers `{claim}`, `POST /api/threads/:id/items/:taskId/release` answers `{ok: true}`; a refusal is a 4xx with `error` (403 untrusted author, 409 finished item or not this thread's). There is no `GET /items`: the list is the review read.
- Tests: `packages/git/src/scm/review.test.ts` (a real temp repo), `routes/thread-review.test.ts`, `routes/thread-items.test.ts`, `work-graph/src/node-routes.test.ts`.

## Goal-state job (`goal-wiring.ts`)

`startGoalJob(wiring)` builds the goal service, runner and trigger from `@sovereign/work-graph` only when `goals.enabled` is true at boot; a change to `enabled` needs a restart (model, budget and debounce are read live). Stored through `createForgeGoalStore` over the Forge meta store. The service's `changed` hook emits `goal.changed` on the bus. It returns `{ service, cards(membrane), wake(membrane), stop }`. `bootstrap.ts` uses them, only when the job exists, to mount the read-only `/api/goals` routes, register the `goals` WebSocket channel and bind the `goal_list` tool; with `goals.enabled` false, none of the three exists. The runner's `written` hook emits `goal.assessed`. No route writes a goal, since nothing tells a person's request from an agent's. Real ports: `createChatCompletionGoalModel` (one non-streaming `/chat/completions` call to the endpoint the route chose, key from `getSecret`, timeout 5 min), `createGoalEmbeddingPort` (`embedText`, `search_query`), `createFirstUserMessageReader`, `goalFactsReader` (the whole graph, since 1970, and open decisions). `createRepoCheckouts` lists a repo's local checkouts from the Forge scope of every membrane. `concepts` is the `ConceptImpactPort` (`goal-concept-port.ts`, `createConceptImpactPort`): `bootstrap.ts` passes it only when `graphcoder.enabled` is true, over `mountGraphcoder`'s `structureOf` and `git`. It reads the merge commit from `Change.extra.mergeCommit`, fetches that commit by sha (objects only; no ref, no branch moves), asks `structureOf(checkout, firstParent, mergeCommit)` and answers the pages with `page` set. GraphCoder's structure cache is the cache; the port keeps answered page lists in memory and never throws. `taskMembrane` wakes the job on `task.updated`. Tests: `goal-wiring.test.ts`, `goal-concept-port.test.ts` (one on a real git repo and the real service).
