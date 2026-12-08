# Sovereign Wind Tunnel

End-to-end regression tests for Sovereign. Runs the full server inside Docker with a mock Anthropic API, exercising HTTP + WebSocket surfaces against scripted LLM responses.

## Quick Start

```bash
# From repo root:
./wind-tunnel/run.sh

# Run specific scenarios:
./wind-tunnel/run.sh --scenario s1,s2

# Keep containers after run (inspect state):
./wind-tunnel/run.sh --keep

# Skip Docker rebuild:
./wind-tunnel/run.sh --no-build
```

## Architecture

```
wind-tunnel/
  run.sh                      # Entry point (Docker build + run + teardown)
  mock-llm/
    server.ts                 # Mock Anthropic API (/v1/messages SSE streaming)
  docker/
    sovereign.Dockerfile      # Sovereign headless test image
    mock-llm.Dockerfile       # Mock LLM image
    docker-compose.yml        # Orchestration
  src/
    main.ts                   # Runner — parses args, waits for health, runs scenarios
    client.ts                 # HTTP + WS test client with latency sampling
    scenario.ts               # Scenario interface
    scenarios/
      s1-cold-start.ts        # Server boot + health + WS connect
      s2-thread-lifecycle.ts   # Thread CRUD
      s3-chat-roundtrip.ts    # Full chat send → mock LLM → response via WS
      s4-presence.ts          # Presence thread auto-creation + roles
      s5-thread-messaging.ts  # Cross-thread forwarding
      s6-scheduler.ts         # Cron job CRUD
      s7-ws-events.ts         # WS event propagation
      s8-config-membranes.ts  # Config + membrane endpoints
```

## Scenarios

| ID | Name | Proves |
| --- | --- | --- |
| s1 | Cold Start | Server boots, health responds, WS connects |
| s2 | Thread Lifecycle | Thread create/read/update/list/delete |
| s3 | Chat Roundtrip | Full chat send → queue → SDK → mock API → WS response |
| s4 | Presence Threads | Auto-creation of internal + gateway threads, role assignment |
| s5 | Thread Messaging | Cross-thread message forwarding |
| s6 | Scheduler CRUD | Cron job create/list/delete |
| s7 | WS Events | Thread lifecycle events propagate to WS clients |
| s8 | Config & Membranes | Config endpoint, client config, membrane CRUD |
| s9 | Session Resume | Sessions rehydrate + resume after a restart |
| s10 | AD4M Waker | A second agent's WE-shaped mentions wake presence once each; substrings, other DIDs and own writes never do; no re-delivery after a restart; reply lands (ad4m lane) |
| s50 | Speech Queue | Voice replies at measured model and TTS speeds: first audio soon after the turn, no gaps, stop, mute, stale acks, a silent device |
| s51 | Device Voice | A voice node and two tabs under one device name: the node speaks, else the tab that asked; one mute reaches every connection, new ones included |
| s52 | Spoken Notifications | With "Speak every reply" on, only a typed message's reply is spoken, not a cron's or a `sessions_send`'s; `notifications_send` reaches a voice node and is spoken unless muted |
| s53 | Thread Overview | A rename, a restart (one thread mid-turn) and history reads leave idle threads' `lastActivity` alone; a message moves only its thread; `agentStatus` and `runningSubagents` show a working agent and a running subagent, and clear |

## Mock LLM

The mock implements Anthropic's `/v1/messages` endpoint with SSE streaming. Features:

- **Default**: echoes the user message back
- **Scripted responses**: register patterns via `POST /mock/script`
- **Request log**: query via `GET /mock/log` for assertions
- **Tool use**: return tool_use blocks for MCP testing

### Mock API

| Endpoint             | Method | Purpose                                                                 |
| -------------------- | ------ | ----------------------------------------------------------------------- |
| `/health`            | GET    | Health check                                                            |
| `/v1/messages`       | POST   | Anthropic messages API (streaming SSE)                                  |
| `/v1/models`         | GET    | Model list                                                              |
| `/mock/log`          | GET    | Request log (for assertions)                                            |
| `/mock/log`          | DELETE | Clear request log                                                       |
| `/mock/script`       | POST   | Register scripted response                                              |
| `/mock/scripts`      | DELETE | Clear all scripts                                                       |
| `/mock/voice-timing` | POST   | Voice LLM and TTS take real time until the next reset (see `AGENTS.md`) |

### Scripted response format

```json
{
  "pattern": "regex-to-match-user-message",
  "response": "text response from the assistant",
  "toolUse": {
    "id": "tool_123",
    "name": "tool_name",
    "input": { "key": "value" }
  }
}
```

## Adding Scenarios

1. Create `src/scenarios/sN-name.ts` implementing the `Scenario` interface
2. Register it in `src/scenarios/index.ts`
3. Run with `./wind-tunnel/run.sh --scenario sN`

Each scenario receives a `ScenarioContext` with:

- `client` — pre-configured HTTP + WS test client
- `sovereignUrl` — base URL of the Sovereign instance
- `mockLlmUrl` — base URL of the mock LLM (for script injection + log queries)

Return a `ScenarioResult` with `passed`, `summary`, `metrics`, and `samples`.

## AD4M Lane

Scenario s10 runs Sovereign's mention waker against a real ad4m executor with two agents: a WE user mentions Sovereign's agent in a shared neighbourhood, the waker wakes the presence agent, and its `presence_reply_ad4m` write-back lands in the channel. It runs as an opt-in lane and self-skips otherwise.

### The executor image

The lane runs the executor of an ad4m checkout (e.g. a PR's head), wrapped in a thin image. Build the binaries and languages in the checkout first, then the image:

```bash
# In the ad4m checkout: a release build, the local bootstrap seed and the
# server-link-language bundle (see the ad4m repo's AGENTS.md for the Deno
# snapshot the executor build needs).
cargo build --release -p ad4m --bin ad4m-executor --bin ad4m
(cd bootstrap-languages/local && node generate-seed.mjs)
(cd bootstrap-languages/server-link-language && pnpm build)

# Here: stage those into wind-tunnel/ad4m/exec-image/.stage (gitignored) and build.
AD4M_SRC=<ad4m checkout> ./wind-tunnel/ad4m/build-exec-image.sh swt-ad4m-exec:latest
```

`AD4M_TARGET_DIR` points at a cargo target dir outside the checkout. The image (`ad4m/exec-image/Dockerfile`) is `ubuntu:26.04` plus the binaries, the checkout's own `docker-entrypoint.sh`, its local bootstrap languages and the server-link bundle. The base must run the host-built binary: one built on Ubuntu 26.04 needs glibc 2.43.

The provision step also needs the vendored SDK's build (`vendor/coasys/ad4m/core/lib`, made by `pnpm run build` at the repo root).

```bash
AD4M_EXEC_IMAGE=swt-ad4m-exec:latest ./wind-tunnel/run.sh --ad4m   # s10 by default
```

### Two agents, one neighbourhood

The lane overlays `docker/docker-compose.ad4m.yml`:

- **`link-server`** — ad4m's link-server (built from `vendor/coasys/ad4m/link-server`, `AUTO_ADMIT`), the sync backend of the server-link-language. Holochain is off, as on WE's staging.
- **`ad4m`** — one multi-user executor (MCP + WS-RPC); MCP on host `:14561`, WS-RPC on `:14560`.
- **`ad4m-provision`** (`ad4m/provision.mjs`, before Sovereign boots) — signs up **Hex** (Sovereign's agent) and **Alex** (a WE user, its own DID). Hex makes the channel perspective and publishes it as a neighbourhood over the server-link-language templated with the link-server's URL; Alex joins by URL. On one multi-user executor a joined neighbourhood is the same perspective with a second owner, as on WE's staging node, so Alex's links (signed by Alex) land in the perspective Hex's waker watches. A probe link from Alex must reach Hex's view before the step succeeds. It writes Hex's JWT as Sovereign's ad4m token and both agents' identities to `wind-tunnel/ad4m/.provision/provision.json` (gitignored).
- a **`sovereign`** override that mounts `ad4m/config.json` (`ad4m.host`, agent name `Hex`) and the provisioned dir as its data dir.

Two executors would each need the shared-store languages of ad4m's `tests/js/utils/sharedStores.ts` to find each other's neighbourhood and language, which the image's local bootstrap languages do not set up.

### What s10 checks

Alex registers WE-shaped classes over MCP (`add_model`) and writes records through them (`instance_create`), under the channel:

- `TextBlock` — WE's text block: `text` (`we://text`), `source` (`we://text_source`), `mentions` (`we://mention`), conforming to TextContent and Mentioning by name;
- `Note` — another app: `content` aliased to TextContent's `text`, `cc` to Mentioning's `mentions`;
- `Chat` — text only, no mention relation;
- `Post` — a post root with `mentions` and no text (Mentioning only);
- `CollectionBlock` — a composed record's root (`kind`, `mentions`), no text; a post comment is one of kind `reply`.

`TextBlock`, `Post` and `CollectionBlock` also carry `responses` (`we://response`, many), as WE's `WeNode` does: a reply is never a child, it hangs off what it answers. A reply is written as WE's transcribe module writes it: the reply `TextBlock` first (no parent), then `instance_add_to_collection` adds it to the answered record's `responses`, then one more adds each `we://mention` to the reply.

A wake case passes when the mock LLM log shows a presence turn whose message says it was mentioned, names the item and `By: <Alex's DID> (signature verified)`, and the presence-internal thread history holds that wake exactly once. A quiet case passes when neither shows up within a window of at least 20 s and three times the slowest wake, and a control mention written after the window still wakes.

| Case | Record | Expect |
| --- | --- | --- |
| 1 | TextBlock "@Hexi can you look at this" + mention link to Hex (the reply is scripted here: `presence_reply_ad4m` must land in the channel) | wake |
| 2 | TextBlock "Hex, can you check the build?", no link | wake |
| 3 | TextBlock with Hex's DID in the text, no link | wake |
| 4 | TextBlock source "spoken", "hey Hex what do you think" | wake |
| 5 | TextBlock "the hexagon tiles are done" | none |
| 6 | TextBlock, neutral text, mention link to another DID | none |
| 7 | Hex itself writes a TextBlock naming and mentioning Hex | none |
| 8 | Note, neutral text, `cc` (aliased to mentions) → Hex | wake |
| 9 | Chat "Hex are you around?" | wake |
| 10 | TextBlock naming Hex and linking Hex | wake, once |
| 11 | Restart the Sovereign container: a new mention wakes, none of the earlier ones is delivered again | wake |
| 12 | Post with only a mention link to Hex, its text in a child TextBlock (Mentioning, ad4m #1587) | wake, once, by Alex |
| R1 | Feed reply: a TextBlock "@Hexo yes, see the log" in a feed line's `responses`, then a mention link to Hex (the chip label runs into the next word, so only the link can wake). The case line prints the wake's `Parents:` (a reply is not a `has_child` child, so `(unknown)` is expected today; not asserted) | wake, once, by Alex |
| R2 | Feed reply "thanks Hex, merged" in a feed line's `responses`, no link | wake, once, by Alex |
| R3 | Post comment: a CollectionBlock of kind `reply` in a post's `responses`, its text in a child TextBlock that does not name Hex, only a mention link on the root (Mentioning, ad4m #1587). The case line prints `Parents:` as R1 does | wake, once, by Alex |

s10 prints one line per case (latency, deliveries, author). It restarts the Sovereign container, so keep it out of a run with s9.

## UI Lane

```bash
./wind-tunnel/run.sh --ui                          # screenshots as after-*.png
./wind-tunnel/run.sh --ui --baseline                # from a checkout without the feature: before-*.png, header only
SWT_CHROMIUM=/path/to/chrome ./wind-tunnel/run.sh --ui   # a Chromium other than playwright-core's pinned one
```

`--ui` builds the Sovereign image with the client (`WITH_CLIENT=1`; the build makes throwaway dev TLS certs, which the vite config reads and `.dockerignore` leaves out), starts the stack, runs `src/ui/thread-decisions-shots.ts` instead of the scenarios, and tears down. The script seeds a membrane pair, a thread "Release planning" with three open decisions (two in one membrane, one in the other), one answered decision and one for a second thread, all through the server's decision routes. It then opens the client at 1440x900 and 390x844 and writes `wind-tunnel/.screenshots/<prefix>-{desktop,mobile}-{header-badge,panel}.png`.

It checks that the header badge (a compact count pill) reads 3, that the panel lists exactly the thread's three open decisions (not the other thread's, not the answered one), and that nothing is written to `/api/forge/views`. A last step, in a third desktop context (it changes the scene), answers two of the three (one by an option chip, one by text; they sit in two membranes) with every `/api/forge/decisions/resolve` response held back 8 s (a real thread can take the message that slowly), every decision list read slowed to 300 ms, and a burst of `forge.updated` (a change to the other thread's decision every 30 ms, as while agents edit plans), and asserts that within 3 s both rows have left the panel, the third remains and the badge reads 1. The screenshots are deterministic: frozen browser clock (set from the seeded decisions' timestamps), no animations, fixed locale, timezone, scheme, scale and font stack, pre-set device name, and the header's status dot (it follows the agent backend's connection, which flaps in the container) hidden in every shot, so before and after differ only by the change. Hidden, not masked: a Playwright mask paints over whatever covers the dot, such as the panel's close button. Two runs against fresh containers give byte-identical files.

`--ui-script <name>` runs another script from `src/ui/` (default `thread-decisions-shots`). `--ui-script forge-review-shots` seeds one pull request from `fixtures/forge-review/` and shoots its card at 1440x900 (`<prefix>-forge-review-{overview,review,graph,graph-step,graph-symbol}.png`) and the Review tab at 390x844 (`<prefix>-forge-review-mobile.png`); with `--baseline` only the Overview shot. `./wind-tunnel/run.sh --ui --ui-script theme-tabs-shots` opens two tabs in one browser context, picks a theme in tab A through the real picker, and checks that tab B takes it without a reload (the `storage` event) and that a second context (another device) does not. With `--baseline` it expects B to stay unchanged. Shots: `<prefix>-{tab-A,tab-B,other-device}.png`.

`./wind-tunnel/run.sh --ui --ui-script forge-canvas-shots` seeds a pantry shop on the `forge-review` membrane (two goals, five streams, issues and pull requests over three milestones, two in the past, depends-on edges, concept places, labels and two untagged items) and shoots the Forge canvas at 1600x1000: `<prefix>-forge-canvas-{fit,focus,unscheduled,dragged,concepts,outline-goals,outline-concepts,plan,key,kanban}.png`. It checks the served graph, that a milestone change drops a stored position, the ruler's counts, that a dragged card keeps its place over a reload, the Tree panel's Concepts tab, both Outline groupings and the Overview's Plan section. With `--baseline` it skips the planning data and takes `fit`, `focus` and `tree`; remove `forge.milestones` and `forge.mentalModels` from the base checkout's `docker/config.json` first.

`./wind-tunnel/run.sh --ui --ui-script thread-crons-shots` shoots the cron list in the thread settings dropdown, the add-cron form and a refused create. With `--baseline` (on a checkout from before the change) it shoots the old list and the Manage Crons modal.

`./wind-tunnel/run.sh --ui --ui-script device-mute-shots` shoots the header speaker button (the device's mute) and the thread actions menu, and checks that every tab of a device follows a mute, a tab opened later shows it, and "Speak every reply" keeps its tick over a reload. With `--baseline` it only takes the two shots a build without the change also has. Shots: `<prefix>-{desktop,mobile}-{header-speaker,header-muted,thread-menu,thread-menu-speaking}.png`.

`./wind-tunnel/run.sh --ui --ui-script split-shots` drives the workspace/chat split on one seeded thread: by mouse at 1440x900 and by touch (CDP `Input.dispatchTouchEvent`) at 390x844. It checks where each drag rests and how big the panes are; that a closed workspace leaves no handle and the chat fills the split; that a closed chat leaves the desktop its right-edge tab and the phone its bottom bar, each opening the split on a click or tap and dragging with the snap zones; the header button reopening either, the slide, the phone handle's buttons, the state after a reload, a 900 px window, Cmd/Ctrl+Shift+E, that the chat input stays on screen when the viewport is cut to 480 px, as an on-screen keyboard cuts it, and that the phone's bottom clears an emulated home-indicator inset. Shots: `<prefix>-desktop-{split,mid-drag,ide-closed,chat-closed}.png` and `<prefix>-mobile-{both,ide-full,ide-home-indicator,chat-full}.png`. With `--baseline` (a build without the change) it checks nothing and shoots the scenes that build can show; the old phone layout has no `both`. To take those shots without copying the script, start the stack from a checkout of the base ref (`SWT_WITH_CLIENT=1 docker compose -f docker/docker-compose.yml up -d --build`), run `npx tsx src/ui/split-shots.ts --baseline --prefix before` from this checkout, and take that stack down with `docker compose -f docker/docker-compose.yml down -v`.

`./wind-tunnel/run.sh --ui --ui-script thread-files-shots` writes four test files under an org root, opens three on a thread by clicking in the tree, and checks the file view at 1440x900 and 390x844: one header row with the file right under it; the open files scrolling sideways with the shown one in view, by a swipe that leaves the view up; the phone drawer with the view picker at the right of its header; the picker's own row on another view; and the "⋯" menu with Download, View, Edit and Save. A second browser context (another device) checks that the open files follow a switch and a close live and after a reload, that unsaved edits stay on screen, and that each thread keeps its own list. Shots: `<prefix>-thread-files-{desktop,desktop-held-draft,phone,phone-full,phone-drawer,phone-drawer-views,phone-git,phone-menu,phone-menu-edit,phone-empty}.png`. With `--baseline` (a build without the change) it checks nothing and takes `before-thread-files-{desktop,phone,phone-full,phone-view-menu,phone-drawer}.png`; start that stack from a checkout of the base ref and run the script from this checkout, as for `split-shots` above.

`./wind-tunnel/run.sh --ui --ui-script file-tree-storm` checks that a storm of file changes does not flood the browser with tree requests. It makes an org root, restarts the Sovereign container so the file watcher takes it, opens `shown/` in the tree with `hidden/a/b/c/` collapsed, and writes 300 files into the deep folder and 31 into the shown one over about 3 s. It asserts at most 15 `/api/files/tree` requests, at most 2 in flight, no failed request, and a row for the file written last. It takes no screenshots. With `--baseline` (a build without the change) it prints the same numbers and checks only that the page heard of every write; run it from a checkout of the base ref with the script and `src/ui/lib.ts` copied in.

`./wind-tunnel/run.sh --ui --ui-script perf-budgets` asserts performance budgets on two interactions of the client: the pointer sweeping the rows of the header's thread picker, and the wheel scrolling a long conversation. It prints the input timing, the main thread times and the counts, and fails when a count passes its limit (elements per style recalculation and per input event, recalculations and layouts per frame, forced layouts, DOM nodes and their growth). Times are printed, not asserted. A run keeps its Chrome traces in `wind-tunnel/.screenshots/traces/`. It takes no screenshots, has no `--baseline` mode, and uses the Chromium that `packages/browser` pins (`pnpm install` at the repo root).

`./wind-tunnel/run.sh --ui --ui-script chat-send-history-shots` checks the chat pane on a thread switch (loading, empty, failed with Try again; late history and drafts of a thread left) and a sent message's bubble: idle, failed send and upload, busy with a queued message and a waiting cron notice, a repeated send, the first message of the presence thread, the simple view with "Send now", and the phone. Shots: `<prefix>-chat-{loading,load-failed,pending-idle,send-failed,pending-busy,queue-open,after-dispatch,simple-send-now,mobile-pending}.png`. It has no `--baseline` mode.

`./wind-tunnel/run.sh --ui --ui-script thread-drag-shots` drags threads in the header dropdown and the Overview list, with a mouse at desktop width and with touch at phone width, and checks that the new order is stored, shows on a second page and survives a reload. With `--baseline` it makes the same gestures and asserts nothing. Shots: `<prefix>-thread-drag-{desktop,mobile}-{picker,overview}-{1-grip,2-dragging,3-pin-line,4-result}.png`.

`./wind-tunnel/run.sh --ui --ui-script thread-folders-shots` makes thread folders in the header dropdown and the Overview list, files chats from the ⋯ menu and by drag (mouse at desktop width, touch at phone width), renames and deletes a folder, and checks that each change is stored and shows on a second page. With `--baseline` it shoots the list, the ⋯ menu and the search, and asserts nothing. Shots: `<prefix>-thread-folders-{desktop,mobile}-{picker,overview}-<step>.png`.

## Isolation (HARD RULE)

The wind tunnel runs **only inside Docker containers**. No `--native` mode exists. The runner refuses any `--sovereign-url` pointing at port 5801 (production). Scenarios must never interact with the live production Sovereign instance.
