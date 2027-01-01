# AGENTS.md

Read [PRINCIPLES.md](./PRINCIPLES.md) before making any architectural or implementation decisions. Every contribution must align with these principles — if it doesn't, fix the design, not the principles.

**This repo is public.** Nothing that identifies a deployment goes into tracked files: no real host or tailnet names, LAN/tailnet IPs, MAC addresses, coordinates, home paths, people's names, or captured runtime data (`.data/`, event logs, keys). Tests and docs use neutral stand-ins — `Alex`, `hub`/`worker`/`laptop`, `10.20.30.0/24` or `192.0.2.0/24`, IEEE documentation MACs (`00:00:5e:00:53:xx`), a fictional property location. Deployment-specific values live in the user's config, never in code defaults.

**Agent instructions live in `AGENTS.md` files only.** This root file holds the rules for the whole repo. A folder `AGENTS.md` holds the detail for the code in that folder, and a tool reads it when it reads a file there. Do not create `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md`: a `CLAUDE.md` in a folder makes Claude Code skip every `AGENTS.md` below it. Sovereign's own subagents read only the nearest `AGENTS.md` and cut it at 40,000 characters, so keep each file short, and put a rule that matters in the folder it governs.

## Setup — ad4m submodule

The `@coasys/ad4m` SDK lives in a git submodule at `vendor/coasys/ad4m` (pinned to the `coasys/ad4m` commit the AD4M executor runs, currently `1d7371f68`, the `staging` release 0.13.1-staging.34; the executor's deployed commit is `deployed_sha` in its `status.json`; SDK and executor move together, since the RPC and event API change between releases); `pnpm-workspace.yaml` resolves `@coasys/ad4m` from its `core/`. Check it out **before** `pnpm install`, or workspace resolution fails on the missing package.

```bash
git clone --recurse-submodules <repo>          # fresh clone
git submodule update --init --recursive        # existing clone
pnpm install && pnpm run build                  # build:vendor compiles core first
```

To move the pin: `cd vendor/coasys/ad4m && git fetch && git checkout <commit>`, then commit the updated gitlink in the superproject. Then rebuild the SDK's JavaScript too, not only its types: `cd vendor/coasys/ad4m/core && pnpm install --ignore-workspace --config.lockfile=false && ./node_modules/.bin/tsc; npx rollup -c rollup.config.js` (`tsc` can report type errors in the SDK's own sources but still emits; without `--config.lockfile=false` the install leaves an untracked `core/pnpm-lock.yaml`, and the pre-commit hook then fails on the dirty submodule). Use the SDK's own `tsc` (TypeScript 4.9), not `npx tsc`: `npx` can find a newer global TypeScript, which refuses the SDK's `tsconfig.json` (`moduleResolution` `node10` removed, TS5108) and emits nothing. To make sure the build is new, find `mintSubscriptionId` in `core/lib/index.js`. `build:vendor` emits declarations only, so without this the server runs the old `lib/index.js` against the new types. A running server takes the new build with `POST /api/ad4m/reload`, with no restart and no rebuild (`packages/ad4m/AGENTS.md`). pnpm applies `overrides` only from the workspace root, so the SDK's own `pnpm.overrides` in `core/package.json` has no effect here: `pnpm-workspace.yaml` repeats each one the SDK build needs, scoped to `@coasys/ad4m>` (now `@types/node` 18.11.10, which declares `Array.prototype.at` for the SDK's es2020 `lib`). When a new SDK changes those overrides, update the scoped copy.

`scripts/ad4m-pin-follow.sh` does this on its own when the executor deploys a new `staging` release. Run it on a timer with `AD4M_STATUS_FILE` (the executor's `status.json`), `AD4M_HOST` and `AD4M_TOKEN_FILE` set: it exits when `last_result` is not `deployed`, when `deployed_sha` is already the pin on `origin/main`, or when `chore/ad4m-pin-<first 9 of sha>` is already on origin. Otherwise it makes a sibling worktree from `origin/main`, moves the pin, rebuilds the SDK, runs `pnpm run build`, `pnpm -r check`, `pnpm test` and the ad4m integration test (a skip counts as a failure), changes only the pin line here, pushes the branch, opens a pull request and merges it when every check passes. When a check fails (the new SDK broke Sovereign), it still pushes the pin and opens the pull request as a draft whose body names the failed check and holds the end of its log: fix the break on that branch. When a setup step fails (worktree, SDK build, install, push), it stops, keeps the worktree with the log in `AD4M_PIN_FAILURE.log`, and exits non-zero. `--dry-run` stops before the commit.

With `SOVEREIGN_URL` set (the running Sovereign that this checkout serves), the script also keeps that service in step. After the merge it fast-forwards this checkout (on `main`, with no uncommitted changes), updates the submodule, rebuilds the SDK, runs `pnpm install`, and calls `POST /api/ad4m/reload`: the running process loads the new SDK and reconnects AD4M only, so no agent turn ends. The pin changes no Sovereign source and no package bundles the SDK, so neither a rebuild nor a restart is needed. A reload that does not answer `connected` fails the run; the service keeps the SDK it has. A draft pull request and any failed run go to the user as a notification (the `notifications_send` tool on `/api/mcp`), and to `SOVEREIGN_NOTIFY_THREAD` as a message when that is set.

The SDK API changes, the mention waker and the wake text are in `packages/ad4m/AGENTS.md`.

### A new git worktree of this repo

A fresh `git worktree add` lacks two untracked pieces that the build and tests need:

- **The submodule.** `git submodule update --init --reference <main-checkout>/.git/modules/vendor/coasys/ad4m vendor/coasys/ad4m` borrows objects from the main checkout instead of cloning ad4m.
- **Dev TLS certs.** `ln -s <main-checkout>/.certs .certs` — the client build reads `.certs/localhost.key`.

Then `pnpm install && pnpm run build`.

## Service lifecycle

Sovereign runs under a supervisor (a systemd user unit, `sovereign.service`, on Linux). `bin/sovereign` drives it: `build`, `status`, `start`, `stop`, `restart`, `logs`, `health`. Production serves the compiled `packages/server/dist/index.js`, so source edits change nothing until `bin/sovereign build` runs.

Never signal the server pid directly. Use `bin/sovereign restart` or the supervisor's own restart command — a direct kill leaves the supervisor's view of the process stale. The shutdown rule, the supervisor directives and the single-instance lock are in `packages/server/AGENTS.md`.

A client-only change needs no restart: the server serves `packages/client/dist` as static files (`packages/server/src/index.ts`), so `pnpm --filter @sovereign/client build` ships it on the next page load. A full build restarts the server and ends every running agent turn and subagent run.

## Seed folder (`seed/`)

Default skills ship in `seed/skills/`, not in any harness folder (`.claude/` is ignored). At boot they are copied into a config dir that lacks them: `seed/README.md`.

## Rebuild semantics

A rebuild severs in-flight agent turns rather than draining them. Draining deadlocks whenever the rebuild is triggered from inside an in-flight session, which is the common case. Recovery is `packages/agent-backend/src/resume.ts`, which runs at boot over `active-sessions.json`:

- **Tier 1** — replay the in-flight message-queue head.
- **Tier 2** — drop the entry when the assistant turn actually completed before shutdown; invalidate when the backend session file has gone.
- **Tier 3** — synthesize a continuation message, quoting the in-flight prompt. Always-on: the backend's session resume rehydrates a transcript and then waits for input, so a mid-turn session otherwise sits idle forever.
- **tool-await** — a `PreToolUse` hook was holding the backend open (currently `AskUserQuestion`). The backend re-fires the tool on resume, so synthesizing a continuation here would duplicate it. Short-circuit instead.

## Tests

`pnpm test` runs `vitest run` at the repo root — the real gate. The root `vitest.config.ts` collects `packages/*/src/**/*.test.ts`. A package without its own vitest config runs its tests through that root config (`"test": "vitest run --root ../.. packages/<pkg>/"`), so `pnpm --filter <pkg> test` runs exactly that package's tests. A new package needs the same script — a bare `vitest run` from the package directory matches no files.

### Rebuild dist after touching a shared package's runtime code

Workspace packages resolve each other through the `exports` map (`types`/`development` conditions point at `src/*.ts`; `default` points at `dist/*.js`). Vitest's default resolution picks the `default` condition, so a change to a runtime function in one package (e.g. `@sovereign/core`, `@sovereign/primitives`, `@sovereign/chat`) stays invisible to any other package's tests until that package's `dist/` gets rebuilt (`cd packages/<name> && npx tsdown`). `tsc --noEmit` never catches this gap — it type-checks against `src/` regardless of the `exports` condition. Symptom: a test asserting the new behavior fails, returning the old output, even though the source edit looks correct. Type-only edits (new interface fields, etc.) need no rebuild; only edits to functions/values that cross a package boundary at runtime do.

### solid-js resolves to its SSR build under vitest — `createEffect` never fires

`vitest.config.ts` sets no `test.environment` (defaults to Node) and adds no resolve conditions, so Node's built-in `"node"` export condition wins solid-js's `package.json` `exports` map — every test import of `solid-js` resolves to `dist/server.js` (the SSR build), never the reactive client build (`dist/dev.js`/`dist/solid.js`), regardless of `NODE_ENV`. That build keeps `createSignal`/`createRoot` working normally, but `createEffect` callbacks never run — not on creation, not on a tracked signal write. Any store using `initPresence`'s pattern (`createEffect(() => { const key = threadKey(); ... })`) consequently resists direct testing as written; this went uncaught because no existing test exercises `initPresence` or any other `createEffect`-based store directly. Two ways around it, depending on what the store needs:

- Prefer a plain polled watcher (`setInterval` comparing the accessor's current value against a `lastSeen` local) over `createEffect` for App-level "react to signal X with an async side effect" stores. This keeps the store a plain function, testable with real timers/`vi.useFakeTimers()`, with no dependency on which solid-js build the resolver picks. See `packages/client/src/features/chat/summary-store.ts`.
- A store that genuinely needs `createEffect` still won't run its callback body inside a vitest run — treat that code as covered only by manual/browser verification, never by unit assertions.

This artifact belongs to test resolution only — the client's real Vite/browser build always resolves the proper reactive build, so production behavior stays unaffected.

## Wind tunnel (`wind-tunnel/`)

End-to-end regression tests against a Dockerised Sovereign instance with a mock Anthropic API. The quick start, the scenario traps, the ad4m and UI lanes, the mock GitHub and the Docker config are in `wind-tunnel/AGENTS.md`.

### Isolation (HARD RULE — NON-NEGOTIABLE)

The wind tunnel runs **only inside Docker containers**. No `--native` mode exists — it was removed. The runner hard-refuses any `--sovereign-url` pointing at port 5801 (production). Scenarios must NEVER interact with the live production Sovereign instance. This rule applies to all agents, all sessions, no exceptions.

## Agents never add remotes or publish

`publish-guard.ts` (agent-backend) is a hard block in both backends: the Claude Code `PreToolUse` hook denies the Bash call, and the local-llm Bash tool returns the denial as its error. It refuses `git remote add|set-url|rename`, `git config` writes of `remote.*.url` / `url.*.insteadOf`, `git push` to a URL or path instead of an existing remote, `git subtree push`, `gh repo create|fork`, and `rad auth|init|publish|seed|push`, `rad node start`, `rad remote add`. Pushing a branch to a remote the repo already has stays allowed. Local repos stay local; the user adds remotes and publishes by hand. Forge rethink bug drafts take only forge items as evidence, never plans or tasks (local files), so an approved draft cannot carry private plan text to a public issue.

## Edits go through the edit tools, not the shell

Shell edits (sed -i, heredoc rewrites, Python read-modify-write) fail silently and skip the diff review, so Sovereign removes the push toward them and gives the batch power to the tools (`replace_all`, `edit_files`, see `packages/code-edit/AGENTS.md`):

- **No bash-first steer.** In bypass and auto permission modes the bundled Claude CLI adds a reminder telling the model to edit files with sed, heredocs or scripts. Every session's `env` sets `BASH_FIRST_OFF_ENV` (`CLAUDE_CODE_THRIFTY_SONIC=0`, an internal CLI flag) in `claude-code.ts`. `bash-first-steer.test.ts` runs the real CLI against a stub API and fails if an SDK upgrade renames the flag; wind-tunnel s36 forces the flag on in the container and checks the override wins.
- **No hard block (yet).** `shell-edit-guard.ts` parses a Bash command and names any shell file edit in it (`sed`/`perl`/`ruby -i`, `awk -i inplace`, `cat`/`echo`/`printf`/`tee` authoring, scripts that write files; `/tmp` and `mktemp` targets are scratch). It is **not wired in**: a deny hook proved too blunt, since shell edits are sometimes warranted. It stays as the candidate first layer of a future decision gate (rules, then possibly a Jev-like decision model). Until then, watch the tool-usage metrics to see whether the steer removal and the batch tools are enough.

## One local model, one thread

A local model on a server serves one thread. Only a user's confirmation moves it, and every turn passes one check at `sendMessage`. Rules: `packages/agent-backend/AGENTS.md` (Model lock).

## API traps

- **Thread history** (`GET /api/threads/:threadId/history`) comes from the chat routes, which mount before the threads routes. Its 5 s response cache drops a thread's entry on every `chat.turn` and `chat.message.sent`, so readers without an SSE stream still see new turns.
- **Crons:** `GET /api/crons` renders each payload as `{kind: 'agentTurn', message, text}`, while the store keeps `{kind: 'sovereign.userMessage', threadKey, prompt, label}`. `PATCH /api/crons/:id` accepts either shape and rejects any other payload, so a read-modify-write round trip stays safe.

## Pull request descriptions

Every PR description has What, Why and How sections, a change map (numbered bold group lines, each followed by bullets), and a `<!-- change-map v1 -->` block that binds each change-map bullet (`G.B: <unit ids, files or folders/>`) to the code it describes. `graphcoder change-map list --repo . --base <base> --head HEAD` prints the changed units; `graphcoder change-map check … --body <file>` must exit 0 on the current head before review and after every push. The Forge's Graph diff tab shows the PR step by step from that block.

## Where the detail lives

Each file holds the sections named here. Where a section spans several packages, it sits with the package that owns its entry point.

- `packages/ad4m/AGENTS.md` — SDK API changes to know, the mention waker, wake text config, routing a reply to the thread that wrote.
- `packages/agent-backend/AGENTS.md` — post-rebuild session conflicts, model lock, one session per thread, Claude Agent SDK and model catalog, subagents (`agents_spawn`), turns cut short, context management.
- `packages/agent-backend/src/mcp/AGENTS.md` — Sovereign's MCP tools and each session's MCP set by role (thread, subagent, call), the same for every harness; MCP opt-outs; the `skill` and `web_search` tools.
- `packages/agent-backend/src/image-canvas/AGENTS.md` — the `image_canvas_*` tools.
- `packages/agent-backend/src/harness/AGENTS.md` — subagent harnesses (other coding-agent CLIs).
- `packages/agent-backend/src/local-llm/AGENTS.md` — the local-LLM harness: measures, loop budget, time limits, sampling, oMLX probe findings; the byte-stable request prefix (frozen system prompt, reminders, append-only tools); context management (budget, hysteresis, the kept request, announced steps); tools: the MCP client, turn-start tool loading and ToolSearch, Edit match tiers, large-output spill files, tool-call repair, Bash/Glob/Read limits.
- `packages/context-metrics/AGENTS.md` — context metrics.
- `packages/browser/AGENTS.md` — managed browser sessions: lifetime, cap, idle expiry.
- `packages/client/AGENTS.md` — dictation draft bubble, file quick-open, file panel tree, file chips and Mermaid in messages, the jsdom render-test exception to the solid-js rule above.
- `packages/client/src/features/forge/AGENTS.md` — Forge client: Tree panel, goal tree on the canvas, Kanban, phone layout, gestures, Decisions views.
- `packages/code-edit/AGENTS.md` — symbol edit tools (`mcp__code__edit`), their gotchas.
- `packages/code-index/AGENTS.md` — keeping codegraph indexes in step with files.
- `packages/embeddings/AGENTS.md` — local vector store, score, chunk limits, the background notes indexer and its `embeddings.index` config.
- `packages/files/AGENTS.md` — file watcher (inotify limits and watch caps, ignored names, inode rule).
- `packages/local-models/AGENTS.md` — local model servers (start, stop, load), memory rules, locked servers, `localModels` config.
- `packages/forges/AGENTS.md` — the `Forge` interface, GitHub adapter, transport, discovery.
- `packages/graphcoder-core/AGENTS.md` — all of Graphcoder (core, server, CLI, ports, structure, concept map). Spans three packages and the server's composition root; the other two packages point here.
- `packages/notifications/AGENTS.md` — rule and agent notifications, web push, the thread link, the client contract.
- `packages/presence/AGENTS.md` — presence threads, prompt layers, simple conversation.
- `packages/scheduler/AGENTS.md` — crons and their routes.
- `packages/server/AGENTS.md` — shutdown rule, supervisor directives, single-instance lock, one managing unit, PDF export, chat uploads (size limit, timeout), request guard, data stores.
- `packages/server/src/hazards/AGENTS.md` — hazard monitor.
- `packages/primitives/AGENTS.md` — git load.
- `packages/server/src/pr-watch/AGENTS.md` — PR watch tools and polling.
- `packages/system/AGENTS.md` — device file viewer, network map.
- `packages/tasks/AGENTS.md` — holonic task system, stores, outbox, providers, MCP tools.
- `packages/threads/AGENTS.md` — `POST /api/threads` model field.
- `packages/timeline/AGENTS.md` — timeline events, storage, API.
- `packages/voice/AGENTS.md` — voice replies (what gets spoken, one speaker per device, speech queue).
- `packages/work-graph/AGENTS.md` — Forge work graph server side: scope, trusted authors, sync, builder, plans, epics, categories, events, tracked items, overlay, routes, Decisions (in `packages/work-graph/src/AGENTS.md`, with the classifier), rethink. The Forge client text is in `packages/client/src/features/forge/AGENTS.md`; this file points to it.
- `services/AGENTS.md` — TTS services.
- `services/litellm/AGENTS.md` — LiteLLM proxy (local inference routing).
- `services/voice-node/AGENTS.md` — voice node push-to-talk.
- `wind-tunnel/AGENTS.md` — wind tunnel: quick start, scenario traps, ad4m and UI lanes, mock GitHub, API shapes, Docker config.

## Config: call threads and tool profiles

A call thread is silent unless it calls `say`, and a turn that asked the presence thread says nothing. It may only speak, ask the presence thread, edit its video tile, and leave the call, on every harness (`packages/agent-backend/AGENTS.md`, Call threads). `packages/call-presence` is the process that joins the call: the participant, its HTML tile and the tile edit API that `call_tile` writes to.

`agentBackend.localLlm.toolProfiles` (name → a tool name list, or `{tools, toolChoice?: 'auto'|'required'|'schema', replyTool?}`; default `call: {tools: [say, ask_presence, call_tile, leave_call], toolChoice: 'auto', replyTool: 'say'}`) and `profilePrompts` (name → system prompt; `<name>:text` is the prompt of a claude call session) are defined in config `types.ts`/`defaults.ts`/`schema.ts`. A thread with `toolProfile` set gets only those tools. `calls.harness` (default `local`) and `calls.model` (default `qwen4-35b-a3b`) are the harness profile and model of a call that names none.

`calls` config (`defaultInput` `stt`|`waker`, `addressNames` default `['Hex']`, `followUpMs` default 0) sets how call threads get lines and when Hex answers; see `packages/threads/AGENTS.md` (`listen`, the gate) and `packages/ad4m/AGENTS.md` (Call record feed). Like the tool profiles it is in `types.ts`, `defaults.ts` and `schema.ts`, or the whole config is rejected.
